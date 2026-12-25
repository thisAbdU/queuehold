import { noopLogger, type Db, type Logger, type NotificationRecord } from './types.ts'

/**
 * Notification adapter.
 *
 * Records are created inside the allocation transaction and are durable whether or not any
 * provider exists. Simulated and real delivery are never conflated: the `delivery` column
 * says which one actually happened, and the dashboard shows it.
 *
 * ponytail: one function with one branch, not a provider registry. Add a second provider
 * when there is a second provider.
 */
export interface NotifyConfig {
  resendApiKey?: string | undefined
  fromAddress?: string | undefined
}

export async function deliverPendingNotifications(
  db: Db,
  config: NotifyConfig,
  log: Logger = noopLogger,
  limit = 50,
): Promise<{ simulated: number; sent: number; failed: number }> {
  const pending = await db.call<NotificationRecord>('claim_pending_notifications', { p_limit: limit })
  const counts = { simulated: 0, sent: 0, failed: 0 }

  for (const note of pending) {
    if (!config.resendApiKey) {
      await db.scalar('record_notification_delivery', {
        p_notification_id: note.id,
        p_status: 'simulated',
        p_delivery: 'simulated',
      })
      counts.simulated += 1
      // The private link is deliberately absent from this log line.
      log('notification.simulated', { notification_id: note.id, kind: note.kind })
      continue
    }

    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: config.fromAddress ?? 'QueueHold <onboarding@resend.dev>',
          to: [note.to_address],
          subject: note.subject,
          text: note.purchase_url ? `${note.body}\n\n${note.purchase_url}` : note.body,
        }),
      })
      if (!response.ok) throw new Error(`resend responded ${response.status}`)
      const body = (await response.json()) as { id?: string }

      await db.scalar('record_notification_delivery', {
        p_notification_id: note.id,
        p_status: 'sent',
        p_delivery: 'live',
        p_provider_message_id: body.id ?? null,
      })
      counts.sent += 1
      log('notification.sent', { notification_id: note.id, kind: note.kind })
    } catch (error) {
      await db.scalar('record_notification_delivery', {
        p_notification_id: note.id,
        p_status: 'failed',
        p_delivery: 'live',
        p_error: error instanceof Error ? error.message : String(error),
      })
      counts.failed += 1
      log('notification.failed', { notification_id: note.id })
    }
  }

  return counts
}

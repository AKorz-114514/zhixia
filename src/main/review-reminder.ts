import { Notification, type BrowserWindow } from 'electron'
import type { SettingsStore } from './settings'
import type { LibraryService } from './library'
import {
  localDateKey,
  reviewReminderBody,
  shouldNotifyReview
} from '../core/review-settings'

/**
 * App-level review reminder.
 *
 * Notifications are only possible while Zhixia is running (Windows Toasts are
 * delivered by this process, not a background service). We check once a minute
 * and remember the local date of the last notification to avoid repeated popups
 * on every tick. The decision itself is pure and unit-tested in
 * src/core/review-settings.ts.
 */
export class ReviewReminder {
  private timer: NodeJS.Timeout | null = null
  private lastNotifiedDate: string | null = null
  private ticking = false

  constructor(
    private readonly settings: SettingsStore,
    private readonly library: LibraryService,
    private readonly getWindow: () => BrowserWindow | null,
    private readonly intervalMs = 60_000
  ) {}

  start(): void {
    if (this.timer) return
    void this.tick()
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Reset once-per-day state when the user changes reminder settings. */
  reset(): void {
    this.lastNotifiedDate = null
    void this.tick()
  }

  async tick(now = new Date()): Promise<void> {
    if (this.ticking) return
    const review = this.settings.getReviewSettings()
    if (!review.reminderEnabled) return
    this.ticking = true
    try {
      const plan = await this.library.reviewPlan(20)
      const today = localDateKey(now)
      if (
        !shouldNotifyReview({
          dueCount: plan.totalDue,
          settings: review,
          now,
          lastNotifiedDate: this.lastNotifiedDate
        })
      ) {
        return
      }
      this.lastNotifiedDate = today
      if (!Notification.isSupported()) return
      const notification = new Notification({
        title: '知匣 · 今天该复习了',
        body: reviewReminderBody(plan.totalDue)
      })
      notification.on('click', () => {
        const win = this.getWindow()
        if (!win || win.isDestroyed()) return
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
        win.webContents.send('app:navigate', 'review')
      })
      notification.show()
    } catch {
      // A reminder must never break the app. The next tick will try again.
    } finally {
      this.ticking = false
    }
  }
}

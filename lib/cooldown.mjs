export class CooldownTracker {
  constructor() {
    this.lastDispatchAt = 0;
  }

  record(now = Date.now()) {
    this.lastDispatchAt = now;
  }

  check(cooldownSec, receipt = null, now = Date.now()) {
    const windowMs = Math.max(0, Number(cooldownSec) || 0) * 1000;
    if (windowMs === 0) {
      return { active: false, remainingMs: 0 };
    }
    const receiptAt = Number(receipt?.atMs) || 0;
    const lastAt = Math.max(this.lastDispatchAt, receiptAt);
    if (!lastAt) {
      return { active: false, remainingMs: 0 };
    }
    const elapsed = now - lastAt;
    if (elapsed >= 0 && elapsed < windowMs) {
      return { active: true, remainingMs: windowMs - elapsed };
    }
    return { active: false, remainingMs: 0 };
  }
}

/**
 * Race-free 5-minute empty-room grace timer controller.
 * Ensures the bot never terminates immediately on silence or temporary departures,
 * and cancels cleanly if a human participant returns before the grace period expires.
 */
export class EmptyRoomGraceController {
  private timer: NodeJS.Timeout | null = null;
  private hasSeenHumanParticipant = false;
  private inGracePeriod = false;
  private finalized = false;

  constructor(
    private readonly graceSeconds: number,
    private readonly onGraceExpired: () => void,
    private readonly onStateChange?: (state: 'EMPTY_GRACE_PERIOD' | 'PARTICIPANT_RETURNED') => void
  ) {}

  public updateHumanCount(humanCountExcludingBot: number): void {
    if (this.finalized) return;

    if (humanCountExcludingBot > 0) {
      this.hasSeenHumanParticipant = true;
      if (this.inGracePeriod) {
        if (this.timer) {
          clearTimeout(this.timer);
          this.timer = null;
        }
        this.inGracePeriod = false;
        this.onStateChange?.('PARTICIPANT_RETURNED');
      }
      return;
    }

    if (this.hasSeenHumanParticipant && !this.inGracePeriod) {
      this.inGracePeriod = true;
      this.onStateChange?.('EMPTY_GRACE_PERIOD');
      this.timer = setTimeout(() => {
        if (!this.inGracePeriod || this.finalized) return;
        this.finalized = true;
        this.inGracePeriod = false;
        this.onGraceExpired();
      }, this.graceSeconds * 1000);
    }
  }

  public isInGracePeriod(): boolean {
    return this.inGracePeriod;
  }

  public dispose(): void {
    this.finalized = true;
    this.inGracePeriod = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/**
 * An OTP sender that keeps the messages instead of sending them, and reveals
 * the code -- which a real sender must never do (see src/auth/otp.ts).
 */
import type { OtpPurpose, OtpSender } from "../src/auth/otp.ts";

export class FakeOtpSender implements OtpSender {
  readonly name = "fake-sms";
  readonly revealsCode = true;

  readonly sent: Array<{ phone: string; code: string; purpose: OtpPurpose }> = [];
  /** Set to make sending throw, like an SMS gateway being down. */
  failing = false;

  async send(phone: string, code: string, purpose: OtpPurpose): Promise<void> {
    if (this.failing) throw new Error("sms gateway unavailable");
    this.sent.push({ phone, code, purpose });
  }

  last(): { phone: string; code: string; purpose: OtpPurpose } {
    const message = this.sent[this.sent.length - 1];
    if (!message) throw new Error("no OTP was sent");
    return message;
  }
}

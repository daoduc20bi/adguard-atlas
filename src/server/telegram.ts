import type { IncomingMessage } from 'node:http';
import type { AuthStore } from './auth';

interface TelegramUpdate {
  message?: {
    text?: string;
    from?: { id?: number };
    chat?: { id?: number; type?: string };
  };
}

export interface TelegramBotOptions {
  token: string;
  webhookSecret: string;
  auth: AuthStore;
}

/** Handles only /otp messages. The Telegram sender ID, never a browser field,
 * is the identity used to issue the one-time code. */
export class TelegramBot {
  private readonly lastIssued = new Map<string, number>();
  constructor(private readonly options: TelegramBotOptions) {}

  async handle(req: IncomingMessage, rawBody: string): Promise<{ status: number; body: string }> {
    if (req.headers['x-telegram-bot-api-secret-token'] !== this.options.webhookSecret) {
      return { status: 401, body: 'Unauthorized' };
    }
    let update: TelegramUpdate;
    try {
      update = JSON.parse(rawBody) as TelegramUpdate;
    } catch {
      return { status: 400, body: 'Bad request' };
    }
    const message = update.message;
    const telegramId = message?.from?.id;
    const chatId = message?.chat?.id;
    if (!message?.text || !Number.isSafeInteger(telegramId) || !Number.isSafeInteger(chatId) || message.chat?.type !== 'private' || chatId !== telegramId) {
      return { status: 200, body: 'Ignored' };
    }
    if (!/^\/otp(?:@\w+)?(?:\s|$)/i.test(message.text.trim())) {
      return { status: 200, body: 'Ignored' };
    }

    const id = String(telegramId);
    const now = Date.now();
    const previous = this.lastIssued.get(id) ?? 0;
    if (now - previous < 60_000) return { status: 429, body: 'Rate limited' };
    this.lastIssued.set(id, now);
    const code = this.options.auth.createOtp(id);
    const text = code
      ? `AdGuard Atlas login code: ${code}\nValid for 15 minutes. Single use. Do not share this code.`
      : 'This Telegram account is not registered or has been disabled. Contact the administrator.';
    await this.sendMessage(String(chatId), text);
    return { status: 200, body: 'OK' };
  }

  private async sendMessage(chatId: string, text: string): Promise<void> {
    const response = await fetch(`https://api.telegram.org/bot${this.options.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Telegram API returned HTTP ${response.status}`);
    const result = (await response.json()) as { ok?: boolean };
    if (!result.ok) throw new Error('Telegram rejected sendMessage');
  }
}

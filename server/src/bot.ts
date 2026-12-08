import { chromium, BrowserContext, Page } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';

export interface BotSession {
  id: string;
  meetingUrl: string;
  context: BrowserContext | null;
  page: Page | null;
  captions: string[];
  status: 'JOINING' | 'IN_CALL' | 'COMPLETED' | 'FAILED';
}

export class NativeMeetingBotService {
  private activeSessions: Map<string, BotSession> = new Map();

  public async launchBot(sessionId: string, meetingUrl: string, botName: string = 'Sampark Saathi Bot'): Promise<void> {
    // Isolate each session in its own profile directory to prevent Chromium lock collisions
    const userDataDir = path.resolve(process.cwd(), 'bot_profiles', sessionId);
    if (!fs.existsSync(userDataDir)) {
      fs.mkdirSync(userDataDir, { recursive: true });
    }

    const session: BotSession = {
      id: sessionId,
      meetingUrl,
      context: null,
      page: null,
      captions: [],
      status: 'JOINING',
    };
    this.activeSessions.set(sessionId, session);

    try {
      console.log(`[BOT] Launching native Chromium (cookie-free guest isolation) for session ${sessionId} -> ${meetingUrl}`);

      // Launch headed so user can physically see the bot enter Google Meet without copying employee cookies.
      const context = await chromium.launchPersistentContext(userDataDir, {
        headless: false,
        args: [
          '--use-fake-ui-for-media-stream',
          '--use-fake-device-for-media-stream',
          '--disable-blink-features=AutomationControlled',
          '--autoplay-policy=no-user-gesture-required',
        ],
      });

      session.context = context;
      const page = context.pages().length > 0 ? context.pages()[0] : await context.newPage();
      session.page = page;

      await page.goto(meetingUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      console.log(`[BOT] Page loaded. Turning off mic & camera...`);

      // Give Google Meet time to render lobby controls
      await page.waitForTimeout(3000);

      // Dismiss any initial popups/notices
      try {
        const dismissBtns = page.locator('button:has-text("Got it"), button:has-text("Dismiss")');
        if (await dismissBtns.count() > 0) {
          await dismissBtns.first().click().catch(() => {});
        }
      } catch {}

      // Mute microphone
      try {
        const micSelector = '[aria-label*="Turn off microphone" i], [aria-label*="turn off microphone" i], [data-is-muted="false"]';
        const micBtn = page.locator(micSelector);
        if (await micBtn.count() > 0 && await micBtn.first().isVisible().catch(() => false)) {
          await micBtn.first().click().catch(() => {});
          console.log('[BOT] Muted microphone.');
        }
      } catch (err) {
        console.log('[BOT] Note: microphone toggle not clicked or already muted');
      }

      // Mute camera
      try {
        const camSelector = '[aria-label*="Turn off camera" i], [aria-label*="turn off camera" i]';
        const camBtn = page.locator(camSelector);
        if (await camBtn.count() > 0 && await camBtn.first().isVisible().catch(() => false)) {
          await camBtn.first().click().catch(() => {});
          console.log('[BOT] Muted camera.');
        }
      } catch (err) {
        console.log('[BOT] Note: camera toggle not clicked or already muted');
      }

      // Type guest name if prompted
      try {
        const nameSelectors = [
          'input[aria-label*="name" i]',
          'input[placeholder*="name" i]',
          'input[type="text"]:not([disabled])',
        ];
        for (const sel of nameSelectors) {
          const el = page.locator(sel).first();
          if (await el.isVisible({ timeout: 1500 }).catch(() => false)) {
            await el.click().catch(() => {});
            await el.fill(botName).catch(() => {});
            await el.press('Enter').catch(() => {});
            console.log(`[BOT] Entered bot name via ${sel}: ${botName}`);
            await page.waitForTimeout(1000);
            break;
          }
        }
      } catch {}

      // Click "Ask to join" or "Join now"
      console.log('[BOT] Requesting entry to Google Meet...');
      const joinSelectors = [
        'button:has-text("Ask to join")',
        'button:has-text("Join now")',
        'button[jsname="Qx7uuf"]',
        '[role="button"]:has-text("Ask to join")',
        '[role="button"]:has-text("Join now")',
      ];

      let joined = false;
      for (let attempt = 0; attempt < 8; attempt++) {
        for (const sel of joinSelectors) {
          const btn = page.locator(sel).first();
          if (await btn.isVisible({ timeout: 1500 }).catch(() => false)) {
            const isDisabled = await btn.getAttribute('disabled');
            if (isDisabled === null) {
              await btn.click({ force: true }).catch(() => {});
              console.log(`[BOT] Clicked Join button via selector: ${sel}`);
              joined = true;
              break;
            }
          }
        }
        if (joined) break;
        await page.waitForTimeout(1500);
      }

      if (!joined) {
        console.warn('[BOT] Warning: Could not find enabled Join button after multiple attempts.');
      }

      session.status = 'IN_CALL';

      // Filter function to ensure only real spoken subtitles are recorded, not UI icons or button tooltips
      await page.exposeFunction('onCaptionUpdate', (speaker: string, text: string) => {
        if (!text) return;
        const cleanText = text.trim();
        // Ignore Google Meet UI noise like 'Reframe', 'Backgrounds and effects', 'devices', etc.
        const uiNoise = [
          'meeting_room', 'frame_person', 'Reframe', 'visual_effects', 
          'Backgrounds and effects', 'more_vert', 'devices', 'Share screen', 
          'Take notes with Gemini', 'Press Down Arrow', 'You left the meeting',
          'People', 'Just you', 'Leave call'
        ];
        if (uiNoise.some(noise => cleanText.includes(noise))) {
          return;
        }

        if (cleanText.length > 2) {
          const entry = speaker ? `${speaker}: ${cleanText}` : cleanText;
          session.captions.push(entry);
          console.log(`[CAPTION] ${entry}`);
        }
      });

      // Poll until in meeting, then turn on captions and attach targeted observer
      const attachSubtitleObserver = async () => {
        try {
          if (page.isClosed()) return;

          // Turn on Captions button if available (key 'c' in Google Meet also toggles captions directly!)
          await page.keyboard.press('c').catch(() => {});
          console.log('[BOT] Pressed "c" to toggle Google Meet live captions.');

          await page.evaluate(() => {
            const observer = new MutationObserver((mutations) => {
              for (const m of mutations) {
                m.addedNodes.forEach((node: any) => {
                  if (node.nodeType === 1) {
                    // Google Meet subtitles appear in containers with jscontroller or class containing subtitles
                    const speakerEl = node.querySelector('.zsGIbe, .NWkfec, [data-sender-name]');
                    const textEl = node.querySelector('.ygicle, .iTTPOb, .VbkSUe') || node;
                    
                    const speaker = speakerEl ? speakerEl.innerText : '';
                    const text = textEl ? textEl.innerText : '';

                    if (text && text.trim().length > 0) {
                      (window as any).onCaptionUpdate(speaker, text);
                    }
                  }
                });
              }
            });

            // Target specifically the subtitle container (.a4cQT or .iTTPOb)
            const target = document.querySelector('.a4cQT') || document.querySelector('.iTTPOb') || document.body;
            observer.observe(target, { childList: true, subtree: true });
          });
        } catch (err) {
          console.log('[BOT] Subtitle hook error:', err);
        }
      };

      // Try attaching after admission
      setTimeout(attachSubtitleObserver, 3000);
      setTimeout(attachSubtitleObserver, 10000);

    } catch (err: any) {
      console.error(`[BOT] Error during bot join: ${err.message}`);
      session.status = 'FAILED';
      throw err;
    }
  }

  public async closeBot(sessionId: string): Promise<string> {
    const session = this.activeSessions.get(sessionId);
    if (!session) return '';

    const capturedText = session.captions.join('\n');
    try {
      if (session.context) {
        await session.context.close();
        console.log(`[BOT] Closed browser for session ${sessionId}`);
      }
    } catch (err) {
      console.error('[BOT] Error closing browser:', err);
    }

    session.status = 'COMPLETED';
    this.activeSessions.delete(sessionId);
    return capturedText;
  }
}

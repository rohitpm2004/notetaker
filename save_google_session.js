let playwright;
try {
  playwright = require('playwright');
} catch (e1) {
  try {
    playwright = require('./server/node_modules/playwright');
  } catch (e2) {
    try {
      playwright = require('./bot-engine/node_modules/playwright');
    } catch (e3) {
      console.error('Could not locate playwright.');
      process.exit(1);
    }
  }
}

const { chromium } = playwright;
const path = require('path');
const fs = require('fs');

const targetEmail = process.argv[2] || 'kirsagarmenaka@gmail.com';

(async () => {
  console.log('\n======================================================');
  console.log('  SAMPARK SAATHI - GOOGLE LOGIN FOR BOT');
  console.log('======================================================\n');
  console.log('Opening standard Google Chrome window...');
  console.log(`Please sign in with: ${targetEmail}`);
  console.log('Once you sign in and reach Google Meet, your session will be saved automatically.\n');

  let browser;
  try {
    browser = await chromium.launch({
      channel: 'chrome',
      headless: false,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--disable-features=EnableBoundSessionCredentials',
        '--start-maximized',
        '--no-sandbox',
      ],
    });
  } catch (err) {
    browser = await chromium.launch({
      headless: false,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--disable-features=EnableBoundSessionCredentials',
        '--start-maximized',
        '--no-sandbox',
      ],
    });
  }

  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: null,
  });

  await context.addInitScript(() => {
    try {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    } catch (e) {}
  });

  const page = await context.newPage();

  const signinUrl = targetEmail
    ? `https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmeet.google.com&Email=${encodeURIComponent(targetEmail)}`
    : 'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fmeet.google.com';

  try {
    await page.goto(signinUrl, { waitUntil: 'domcontentloaded' });
  } catch (e) {
    await page.goto('https://accounts.google.com/signin', { waitUntil: 'domcontentloaded' }).catch(() => {});
  }

  console.log('Waiting for you to complete sign-in (email, password, 2FA)... (up to 5 minutes)');

  let signedIn = false;
  for (let i = 0; i < 300; i++) {
    if (context.pages().length === 0) {
      console.log('Browser window was closed by user.');
      break;
    }

    try {
      const cookies = await context.cookies();
      const hasSid = cookies.some(c => c.name === 'SID' || c.name === '__Secure-3PSID' || c.name === 'SSID');
      const currentUrl = page.url();

      const isPostLogin = (currentUrl.includes('meet.google.com') || currentUrl.includes('myaccount.google.com')) &&
                          !currentUrl.includes('/signin') &&
                          !currentUrl.includes('/rejected') &&
                          !currentUrl.includes('ServiceLogin');

      if (hasSid && isPostLogin) {
        signedIn = true;
        break;
      }
    } catch (e) {}

    await page.waitForTimeout(1000);
  }

  if (!signedIn) {
    console.error('Sign-in incomplete or closed before redirection.');
    await browser.close().catch(() => {});
    process.exit(1);
  }

  console.log('\nGoogle Sign-in confirmed! Loading Google Meet session...');
  await page.goto('https://meet.google.com/');
  await page.waitForTimeout(3000);

  const customOut = process.argv[3];
  const authFile = customOut
    ? path.resolve(customOut)
    : path.resolve(__dirname, 'bot-engine', 'google_auth.json');
  await context.storageState({ path: authFile });

  if (!customOut) {
    const accountFile = path.resolve(__dirname, 'bot-engine', 'google_account.json');
    fs.writeFileSync(accountFile, JSON.stringify({
      email: targetEmail,
      verified: true,
      lastVerified: new Date().toISOString()
    }, null, 2));
  }

  console.log('\n======================================================');
  console.log('SUCCESS! Verified Google session captured.');
  console.log(`Account: ${targetEmail}`);
  console.log(`Saved authenticated state to: ${authFile}`);
  console.log('The bot can now join Google Meet calls autonomously without bot blocks!');
  console.log('======================================================\n');

  await browser.close().catch(() => {});
  process.exit(0);
})();

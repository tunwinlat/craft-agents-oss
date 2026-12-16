/**
 * OAuth callback page HTML generation.
 * This module is browser-safe (no Node.js dependencies) so it can be used
 * in both the callback server and the playground preview.
 */

import { CRAFT_LOGO_HTML, PRODUCT_NAME, isAppDeepLinkProtocol } from '../branding.ts';

export type AppType = 'terminal' | 'electron';

/**
 * The page's only script, constant so the CSP can pin it by hash. It reads its inputs
 * from data attributes on <body>: on success it opens the app's deep link (if any) and
 * closes the tab.
 */
export const CALLBACK_PAGE_SCRIPT =
  "(function(){var b=document.body;if(b.getAttribute('data-success')!=='1')return;" +
  "var d=b.getAttribute('data-deeplink');" +
  "setTimeout(function(){if(d)window.location.href=d;window.close();},1500);})();";

/** CSP hashes of callbackPageStyle(true) and callbackPageStyle(false) (a test keeps them in sync). */
export const CALLBACK_PAGE_STYLE_HASHES: readonly string[] = [
  'sha256-eezCcVljYrYhG9yH620AGw9GgGn2Ea9RHzP0HHihJuk=',
  'sha256-CNAdJppivqSV0V9/t6dw1Sef6v+pz8I937SJCtAWt7M=',
];

/** CSP hash of CALLBACK_PAGE_SCRIPT (a test keeps it in sync). */
export const CALLBACK_PAGE_SCRIPT_HASH = 'sha256-JMDBBJzWHtlOlrQTKw3FV20XOJxYGbNqspnZmg9I5MQ=';

/**
 * Headers for every response that serves the callback page. The page loads nothing
 * external; its one stylesheet and one script are allowed only by hash.
 */
export const CALLBACK_PAGE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy':
    `default-src 'none'; style-src ${CALLBACK_PAGE_STYLE_HASHES.map((h) => `'${h}'`).join(' ')}; ` +
    `script-src '${CALLBACK_PAGE_SCRIPT_HASH}'; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
});

/** The page's stylesheet; one variant each for success and failure, pinned by hash in the CSP. */
export function callbackPageStyle(isSuccess: boolean): string {
  return `
    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      width: 100vw;
      height: 100vh;
      /* bg-foreground-2: 2% foreground mixed with background */
      background-color: #f7f7f7;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
    }

    .logo {
      /* Purple accent: oklch(0.62 0.13 293) */
      color: #8b5fb3;
      font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
      font-size: 6px;
      line-height: 1;
      white-space: pre;
      /* Negative letter-spacing to close gaps between block characters */
      letter-spacing: -0.05em;
      /* 48px above the card */
      margin-bottom: 48px;
    }

    .content {
      display: flex;
      flex-direction: column;
      align-items: center;
    }

    .card {
      max-width: 480px;
      border-radius: 8px;
      padding: 16px 24px;
      text-align: center;
      /* Tinted background and shadow based on state */
      ${isSuccess
        ? `/* Success state - green tinted */
      background-color: rgba(34, 120, 60, 0.03);
      box-shadow:
        rgba(34, 120, 60, 0.12) 0px 0px 0px 1px,
        rgba(34, 120, 60, 0.08) 0px 1px 1px -0.5px,
        rgba(34, 120, 60, 0.06) 0px 3px 3px -1.5px,
        rgba(34, 120, 60, 0.04) 0px 6px 6px -3px;`
        : `/* Error state - red tinted */
      background-color: rgba(180, 60, 50, 0.03);
      box-shadow:
        rgba(180, 60, 50, 0.12) 0px 0px 0px 1px,
        rgba(180, 60, 50, 0.08) 0px 1px 1px -0.5px,
        rgba(180, 60, 50, 0.06) 0px 3px 3px -1.5px,
        rgba(180, 60, 50, 0.04) 0px 6px 6px -3px;`
      }
    }

    .status {
      font-size: 14px;
      font-weight: 400;
      /* Text color mixed 50% with foreground for readability */
      color: ${isSuccess ? '#2d6b47' : '#a14040'};
    }

    .hint {
      margin-top: 24px;
      font-size: 13px;
      color: rgba(0, 0, 0, 0.4);
    }

    .return-link {
      display: inline-block;
      margin-top: 16px;
      padding: 10px 20px;
      font-size: 14px;
      font-weight: 500;
      color: #fff;
      background-color: #8b5fb3;
      border-radius: 6px;
      text-decoration: none;
      transition: background-color 0.15s ease;
    }

    .return-link:hover {
      background-color: #7a4fa3;
    }

    @media (prefers-color-scheme: dark) {
      body {
        background-color: #1a1a1a;
      }
      .logo {
        /* Brighter purple in dark mode: oklch(0.68 0.13 293) */
        color: #a882c9;
      }
      .card {
        ${isSuccess
          ? `/* Success state dark - green tinted */
        background-color: rgba(50, 140, 80, 0.03);
        box-shadow:
          rgba(50, 140, 80, 0.12) 0px 0px 0px 1px,
          rgba(50, 140, 80, 0.08) 0px 1px 1px -0.5px,
          rgba(50, 140, 80, 0.06) 0px 3px 3px -1.5px,
          rgba(50, 140, 80, 0.04) 0px 6px 6px -3px;`
          : `/* Error state dark - red tinted */
        background-color: rgba(200, 80, 70, 0.03);
        box-shadow:
          rgba(200, 80, 70, 0.12) 0px 0px 0px 1px,
          rgba(200, 80, 70, 0.08) 0px 1px 1px -0.5px,
          rgba(200, 80, 70, 0.06) 0px 3px 3px -1.5px,
          rgba(200, 80, 70, 0.04) 0px 6px 6px -3px;`
        }
      }
      .status {
        /* Brighter text colors in dark mode */
        color: ${isSuccess ? '#6bc489' : '#e88080'};
      }
      .hint {
        color: rgba(255, 255, 255, 0.4);
      }
    }
  `;
}

/** Escape text for HTML content and quoted attributes. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The deep link if it uses one of the app's own schemes, otherwise undefined. */
function safeDeeplink(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return isAppDeepLinkProtocol(new URL(url).protocol) ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Generate a minimal, clean callback page matching the app's design system.
 * Logo at top, status message in a card below.
 */
export function generateCallbackPage(options: {
  title: string;
  isSuccess: boolean;
  errorDetail?: string;
  appType?: AppType;
  deeplinkUrl?: string;
}): string {
  const { isSuccess } = options;
  // Everything interpolated below is escaped: the error detail and title can come from
  // the callback URL's query, which anyone can craft.
  const title = escapeHtml(options.title);
  const errorDetail = options.errorDetail ? escapeHtml(options.errorDetail) : undefined;
  const deeplinkUrl = isSuccess ? safeDeeplink(options.deeplinkUrl) : undefined;
  const deeplinkAttr = deeplinkUrl ? escapeHtml(deeplinkUrl) : undefined;

  // Status message based on success/error
  const statusMessage = isSuccess
    ? 'Authorization successful'
    : errorDetail
      ? `Authorization failed: ${errorDetail}`
      : 'Authorization failed';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${PRODUCT_NAME} - ${title}</title>
  <style>${callbackPageStyle(isSuccess)}</style>
</head>
<body data-success="${isSuccess ? '1' : '0'}"${deeplinkAttr ? ` data-deeplink="${deeplinkAttr}"` : ''}>
  <div class="content">
    <pre class="logo">${CRAFT_LOGO_HTML}</pre>
    <div class="card">
      <div class="status">${statusMessage}</div>
    </div>
    <div class="hint">${isSuccess ? 'You can now return to the application.' : 'Please close this window and try again.'}</div>
    ${deeplinkAttr ? `<a href="${deeplinkAttr}" class="return-link">${PRODUCT_NAME}</a>` : ''}
  </div>
  <script>${CALLBACK_PAGE_SCRIPT}</script>
</body>
</html>`;
}

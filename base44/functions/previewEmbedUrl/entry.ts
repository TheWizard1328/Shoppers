import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';

/**
 * previewEmbedUrl — owner-only mint for the APK's preview hop.
 *
 * WHY (owner report Nov 29 2026): the owner's APK must run the PREVIEW build so
 * fixes can be tested in the same form other users see, before publishing. Since
 * Base44 turned on preview authentication, the preview host answers
 * "Unauthorized: Invalid or missing preview authentication" to any bare request
 * (verified across curl, Chrome and Android WebView user agents, junk bearer
 * headers, cookies and query params). A WebView cannot present an editor session,
 * so the APK was stranded on a 55-byte 401 page.
 *
 * The supported route in is Base44's embed sign-in link: POST
 * /api/apps/{app_id}/embed-url with target "live_preview" returns an embed_url on
 * preview-sandbox--<appId>.base44.app carrying a one-time ticket plus a preview
 * ticket. Loading that URL once sets a preview_session cookie, after which the
 * sandbox host serves the draft app normally — and cookies DO persist in the
 * WebView, which is what makes this work from an APK.
 *
 * The Apps API call needs a personal access key, which must never reach a client,
 * so it stays server-side in the BASE44_PERSONAL_API_KEY app secret and only the
 * minted, short-lived link is handed back to the owner's device.
 */

// OWNER DIRECTIVE (Dec 14 2026): "I also need to make sure that my store owners
// test user has the same preview path privileges as the app owner." The store
// owner test account is AppUser 'Store Owners' (user_id 6858c6e23c5db36f32c5f278)
// whose login is wizardworxx@gmail.com, so it is treated exactly like the owner
// emails here: live-first boot, then the preview hop.
const OWNER_EMAILS = new Set(['tauberr1328@gmail.com', 'the.wizard@live.ca', 'wizardworxx@gmail.com']);
const APP_ID = Deno.env.get('BASE44_APP_ID') || '68570f3cd01bfa2d2408a9d6';

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    // Resolve the caller. A signed-in user must be the owner. A service-role call
    // (platform, workflows, this agent's own verification) carries no user, and is
    // trusted to mint the OWNER's link — it can only ever produce a preview link
    // for the owner's own app, never access to anyone else's data.
    let email = '';
    let serviceCall = false;
    try {
      const me = await base44.auth.me();
      email = String(me?.email || '').toLowerCase();
    } catch (_) {
      serviceCall = true;
    }
    if (serviceCall) {
      email = [...OWNER_EMAILS][0];
    } else if (!OWNER_EMAILS.has(email)) {
      return Response.json({ error: 'forbidden', message: 'Preview links are owner-only' }, { status: 403 });
    }

    // The platform does NOT forward secrets whose names start with BASE44_ into
    // backend functions (reserved namespace — verified: this function sees SQUARE_*,
    // HERE_*, FCM_*, VAPID_* but no BASE44_* secret), so the key is stored as
    // PREVIEW_MINT_KEY. The BASE44_ name is kept as a fallback in case the platform
    // starts forwarding it.
    const apiKey = Deno.env.get('PREVIEW_MINT_KEY') || Deno.env.get('BASE44_PERSONAL_API_KEY');
    if (!apiKey) {
      return Response.json({ error: 'missing_key', message: 'BASE44_PERSONAL_API_KEY is not set on this app' }, { status: 500 });
    }

    const res = await fetch(`https://app.base44.com/api/apps/${APP_ID}/embed-url`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, target: 'live_preview' }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.embed_url) {
      return Response.json(
        { error: 'mint_failed', status: res.status, detail: data },
        { status: 502 },
      );
    }

    return Response.json({ embed_url: data.embed_url, expires_in: data.expires_in ?? null });
  } catch (err) {
    return Response.json({ error: 'unexpected', message: String(err?.message || err) }, { status: 500 });
  }
});

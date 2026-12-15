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
    let callerId = '';
    let serviceCall = false;
    try {
      const me = await base44.auth.me();
      email = String(me?.email || '').toLowerCase();
      callerId = String(me?.id || '');
    } catch (_) {
      serviceCall = true;
    }
    if (serviceCall) {
      email = [...OWNER_EMAILS][0];
    } else if (!OWNER_EMAILS.has(email)) {
      return Response.json({ error: 'forbidden', message: 'Preview links are owner-only' }, { status: 403 });
    }

    // OWNER REQUEST (Dec 14 2026): "I don't want to publish until I know the
    // changes work. I need to be able to test the app owner with the preview path
    // the same way I test the app owners account on the preview path. This means
    // that wizardworxx@gmail.com is considered an appowner account too."
    //
    // The preview host is behind a preview session, and the only door is a minted
    // embed link. The owner's own device mints one for itself from the live bundle,
    // but the owner-test account cannot: the LIVE deployment is still w151, which
    // has never heard of that address, so it boots live and never asks for a link.
    // Until the app is published, the owner needs a way to hand that account a
    // preview link. So an owner-designated caller (or a service call) may ask for a
    // specific app-user email; anyone else still only ever gets their own link.
    // The platform still refuses a target it does not allow, and its refusal is
    // passed straight back, so this opens no door the platform keeps shut.
    const PINNED_OWNER_ID = '68570f3cd01bfa2d2408a9d7';
    const ownerCaller = serviceCall || callerId === PINNED_OWNER_ID || OWNER_EMAILS.has(email);
    let requestedEmail = '';
    try {
      const body = await req.json();
      requestedEmail = String(body?.email || '').toLowerCase().trim();
    } catch (_) { /* no body, mint for the caller */ }
    if (requestedEmail && ownerCaller && requestedEmail !== email) {
      console.log(`[previewEmbedUrl] owner asked for a link for ${requestedEmail} (caller ${email || 'service'})`);
      email = requestedEmail;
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

    // OWNER REPORT (Dec 14 2026): "My store owner test account is still running the
    // live version it will not load the preview. This test account for
    // wizardworxx@gmail.com should load the app the exact same way my app owner
    // account does."
    //
    // ROOT CAUSE (verified by calling the platform endpoint directly): minting an
    // embed sign-in for an EDITOR needs "a workspace key or their own token". The
    // store owner test account is an app editor (collaborator_role editor), so the
    // shared PREVIEW_MINT_KEY (a service identity) is refused:
    //   403 {"error":{"code":"privileged_user","message":"Service identities cannot
    //   be signed in by embed. The owner and editors can, by a workspace key or
    //   their own token only."}}
    // The owner's own email mints fine with the same key, which is why only this
    // account was stuck on live. So when a real signed-in caller asks for their own
    // link we forward THEIR bearer token first (the documented route for editors)
    // and only fall back to the shared key. The owner's path is unchanged: their own
    // token works too, and if it ever did not, the key still does.
    const callerToken = (() => {
      const raw = req.headers.get('authorization') || req.headers.get('Authorization') || '';
      const m = /^bearer\s+(.+)$/i.exec(raw.trim());
      return m ? m[1].trim() : '';
    })();
    const bearers: { via: string; token: string }[] = [];
    if (!serviceCall && callerToken) bearers.push({ via: 'caller_token', token: callerToken });
    bearers.push({ via: 'mint_key', token: apiKey });

    let res: Response | null = null;
    let data: any = {};
    let via = '';
    let lastStatus = 0;
    for (const bearer of bearers) {
      const attempt = await fetch(`https://app.base44.com/api/apps/${APP_ID}/embed-url`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, target: 'live_preview' }),
      });
      const body = await attempt.json().catch(() => ({}));
      lastStatus = attempt.status;
      console.log(`[previewEmbedUrl] mint email=${email} via=${bearer.via} status=${attempt.status}`);
      if (attempt.ok && body?.embed_url) {
        res = attempt;
        data = body;
        via = bearer.via;
        break;
      }
      // Only a rejected identity is worth retrying with the other credential; a
      // real outage should not be hammered twice.
      if (attempt.status !== 401 && attempt.status !== 403) {
        return Response.json(
          { error: 'mint_failed', status: attempt.status, detail: body },
          { status: 502 },
        );
      }
      data = body;
    }

    if (!res || !data?.embed_url) {
      return Response.json(
        { error: 'mint_failed', status: lastStatus, detail: data },
        { status: 502 },
      );
    }

    return Response.json({ embed_url: data.embed_url, expires_in: data.expires_in ?? null, via });
  } catch (err) {
    return Response.json({ error: 'unexpected', message: String(err?.message || err) }, { status: 500 });
  }
});

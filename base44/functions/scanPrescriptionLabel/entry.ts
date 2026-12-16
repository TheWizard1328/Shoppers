// Slimmed: LLM extraction ONLY — patient matching is now client-side (IDB)
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.4';

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();

    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const requestStartedAt = Date.now();
    const timings: Record<string, number> = {};
    const body = await req.json();
    const { base64Image, fileUrl } = body;

    if (!base64Image && !fileUrl) {
      return Response.json({ error: 'No image data provided' }, { status: 400 });
    }

    const imageSource = fileUrl || base64Image;
    let uploadedFileUrl = imageSource;

    // If base64, upload once to get a URL
    if (imageSource.startsWith('data:')) {
      try {
        const base64Data = imageSource.split(',')[1];
        const mimeType = imageSource.split(';')[0].split(':')[1] || 'image/jpeg';
        const byteCharacters = atob(base64Data);
        const byteArray = new Uint8Array(byteCharacters.length);
        for (let i = 0; i < byteCharacters.length; i++) byteArray[i] = byteCharacters.charCodeAt(i);
        const blob = new Blob([byteArray], { type: mimeType });
        const file = new File([blob], 'prescription_label.jpg', { type: mimeType });
        const uploadResult = await base44.integrations.Core.UploadFile({ file });
        if (uploadResult?.file_url) uploadedFileUrl = uploadResult.file_url;
        timings.uploadMs = Date.now() - requestStartedAt;
      } catch (uploadError) {
        console.warn('[scanPrescriptionLabel] Upload failed, using raw base64:', uploadError.message);
      }
    }

    // Single LLM call — tight JSON-only prompt
    console.log('[scanPrescriptionLabel] Running vision LLM extraction...');
    let extractionResult = null;

    // OWNER REPORT (Dec 7 2026, 4:57 PM): three scans in 14 seconds each died as
    // "Request failed with status code 400" while the vision model was only SLOW —
    // the function log shows every call timing out about 13 s in and a fourth attempt
    // returning the patient in 1.5 s. A slow model is not an unreadable label, so the
    // call is retried here instead of making the driver tap scan again, and a model
    // that never answers now returns 503 (retryable) instead of 400.
    let llmError = null;
    const llmStartedAt = Date.now();
    for (let attempt = 1; attempt <= 2 && !extractionResult; attempt++) {
      try {
        const textResponse = await base44.integrations.Core.InvokeLLM({
          // CONTEXT-BLEED GUARD (owner report Dec 7 2026): the one "successful" scan
          // returned HIS OWN name and phone with every address field empty, i.e. the
          // model answered from the app user's context instead of the image. The
          // prompt now names the image as the only permitted source.
          prompt: `Read ONLY the text printed on the prescription label in this image. Return ONLY JSON, nothing else:
{"patient_name":"","street_address":"","city":"","state":"","zip_code":"","phone_number":"","fridge":false}
"fridge" is true ONLY when the image clearly shows a refrigerated-item mark: a snowflake symbol printed on the label (usually beside the price), or a round blue sticker reading FRIDGE on the bag. Otherwise false.
Rules: use only what is visible in the image. Never use a name, phone number or address from any other source, including the app user's own profile. If the image does not show a readable prescription label, return {} and nothing else.`,
          file_urls: [uploadedFileUrl]
        });

        if (typeof textResponse === 'string' && textResponse.trim()) {
          const cleaned = textResponse.trim().replace(/```json\s*/gi, '').replace(/```\s*/g, '');
          const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
          if (jsonMatch) extractionResult = JSON.parse(jsonMatch[0]);
        } else if (textResponse && typeof textResponse === 'object') {
          extractionResult = textResponse;
        }
        if (extractionResult && !extractionResult.patient_name) extractionResult = null;
      } catch (e) {
        llmError = e;
        console.warn(`[scanPrescriptionLabel] LLM attempt ${attempt} failed:`, e?.message);
      }
      if (!extractionResult && attempt < 2) await new Promise((r) => setTimeout(r, 400));
    }

    timings.llmMs = Date.now() - llmStartedAt;
    timings.totalMs = Date.now() - requestStartedAt;
    console.log('[scanPrescriptionLabel] timings:', JSON.stringify(timings));

    if (llmError && !extractionResult) {
      return Response.json({
        error: 'The label reader timed out. Tap scan again.',
        details: llmError.message,
        retryable: true
      }, { status: 503 });
    }

    if (!extractionResult || !extractionResult.patient_name) {
      return Response.json({
        error: 'Failed to extract data from image. Please ensure the label is clear and readable.',
        details: 'No patient name found'
      }, { status: 400 });
    }

    // IDENTITY GUARD (owner report Dec 7 2026, 4:57 PM): the scan that came back
    // "successful" was the scanning user's own name and phone number with no address,
    // so it matched his own patient record instead of the label he was holding. An
    // answer that carries the caller's own phone number, or their own name with no
    // address at all, is context bleed, not a label read — reject it and make the
    // driver reposition the label instead of silently matching the wrong patient.
    const digits = (value) => String(value || '').replace(/\D/g, '').slice(-10);
    const addressParts = [extractionResult.street_address, extractionResult.city, extractionResult.state, extractionResult.zip_code]
      .filter((part) => String(part || '').trim());
    const callerPhone = digits(user?.phone_number || user?.phone);
    const scannedPhone = digits(extractionResult.phone_number);
    const callerName = String(user?.full_name || '').trim().toUpperCase();
    const scannedName = String(extractionResult.patient_name || '').trim().toUpperCase();
    const looksLikeOwnProfile =
      (callerPhone && scannedPhone && callerPhone === scannedPhone) ||
      (callerName && scannedName === callerName && addressParts.length === 0);
    if (looksLikeOwnProfile) {
      console.warn('[scanPrescriptionLabel] Rejected as the scanning user's own profile:', {
        name: scannedName, hasPhone: !!scannedPhone, addressParts: addressParts.length
      });
      return Response.json({
        error: 'That scan came back as your own profile, not the label. Hold the patient label steady, fill the frame and scan again.',
        details: 'Rejected: extraction matched the scanning user, not the image'
      }, { status: 400 });
    }

    const extractedData = {
      patient_name: extractionResult.patient_name,
      street_address: extractionResult.street_address,
      city_state_zip: [extractionResult.city, extractionResult.state, extractionResult.zip_code].filter(Boolean).join(', '),
      phone_number: extractionResult.phone_number,
      // OWNER REQUEST (Dec 16 2026): a snowflake on the label or a FRIDGE
      // sticker on the bag means a refrigerated item; the form ticks Fridge Item.
      fridge: extractionResult.fridge === true || String(extractionResult.fridge).toLowerCase() === 'true'
    };

    console.log('[scanPrescriptionLabel] Extracted:', extractedData);

    // Return ONLY extracted data — client does matching against IDB
    return Response.json({ extractedData, timings });

  } catch (error) {
    console.error('Error in scanPrescriptionLabel:', error);
    return Response.json({
      error: error.message || 'Internal server error'
    }, { status: 500 });
  }
});

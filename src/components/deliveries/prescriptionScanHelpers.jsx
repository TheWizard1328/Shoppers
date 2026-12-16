import { base44 } from '@/api/base44Client';
import { matchPatientFromIDB } from '../utils/patientMatchIDB';

// OWNER REPORT (Dec 16 2026): label reads were slow. A prescription label is
// large print, so 1400px at 0.82 is still more detail than the reader needs and
// uploads faster than the old 1600px at 0.85.
export const compressImage = (file, maxWidth = 1400, quality = 0.82) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = (event) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      let width = img.width;
      let height = img.height;

      if (width > maxWidth) {
        height = height * maxWidth / width;
        width = maxWidth;
      }

      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      canvas.toBlob((blob) => {
        if (!blob) {
          reject(new Error('Failed to compress image'));
          return;
        }

        resolve(new File([blob], file.name, {
          type: 'image/jpeg',
          lastModified: Date.now()
        }));
      }, 'image/jpeg', quality);
    };
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = event.target.result;
  };
  reader.onerror = () => reject(new Error('Failed to read file'));
  reader.readAsDataURL(file);
});

/**
 * Scan a prescription label image.
 * Backend does LLM extraction ONLY. Patient matching is done client-side
 * against IndexedDB using matchPatientFromIDB.
 *
 * @param {object} options - { file, mode, appUser, activePickupStoreIds, nearestStoreId }
 */
// OWNER REPORT (Dec 7 2026): a slow vision model surfaced to the driver as
// "Request failed with status code 400", which reads like a bad photo. The server now
// retries internally and answers 503 when the model never came back, so retry that
// once here and always prefer the server's own wording for the toast.
const invokeScanFunction = async (payload) => {
  const call = () => base44.functions.invoke('scanPrescriptionLabel', payload);
  try {
    return await call();
  } catch (e) {
    const status = e?.response?.status;
    const serverMessage = e?.response?.data?.error;
    if (status === 503 || e?.response?.data?.retryable) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      try {
        return await call();
      } catch (retryError) {
        throw new Error(retryError?.response?.data?.error || retryError?.message || 'Scan failed');
      }
    }
    throw new Error(serverMessage || e?.message || 'Scan failed');
  }
};

// OWNER REPORT (Dec 16 2026): a label scan made three network trips before any
// answer — client upload, function call, then the function's own upload for the
// vision model. The photo now goes to the function as base64 in the ONE call we
// already make, so the client-side upload is gone (the function still hands the
// model a URL, which happens server-side). Every stage is timed so the next
// report can say where the seconds go.
export const scanPrescriptionLabel = async ({ file, mode = 'base64', appUser, activePickupStoreIds, nearestStoreId, compressed = false }) => {
  const startedAt = Date.now();
  const timings = {};
  // The camera overlay already encodes the frame at the reader's size, so only
  // photos from another source are compressed here.
  const compressedFile = compressed ? file : await compressImage(file);
  timings.compressMs = Date.now() - startedAt;

  let extractedData;

  if (mode === 'base64') {
    const reader = new FileReader();
    const base64Image = await new Promise((resolve, reject) => {
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(compressedFile);
    });
    timings.encodeMs = Date.now() - startedAt - timings.compressMs;

    const beforeInvoke = Date.now();
    const response = await invokeScanFunction({ base64Image });
    timings.readMs = Date.now() - beforeInvoke;
    extractedData = response?.data?.extractedData || response?.extractedData;
    if (response?.data?.timings) timings.server = response.data.timings;
  } else {
    const beforeUpload = Date.now();
    const uploadResult = await base44.integrations.Core.UploadFile({ file: compressedFile });
    timings.uploadMs = Date.now() - beforeUpload;
    const beforeInvoke = Date.now();
    const response = await invokeScanFunction({ fileUrl: uploadResult.file_url });
    timings.readMs = Date.now() - beforeInvoke;
    extractedData = response?.data?.extractedData || response?.extractedData;
    if (response?.data?.timings) timings.server = response.data.timings;
  }

  if (!extractedData) {
    throw new Error('LLM extraction returned no data');
  }

  console.log('[scanPrescriptionLabel] LLM extracted:', extractedData);

  // OWNER REQUEST (Dec 16 2026, refined): the snowflake seen on the label is
  // carried on the result and applied when a patient is actually chosen (the
  // 100% auto-match, a picked lower match, or a new patient), not at raw scan
  // time — otherwise abandoning a scan would leave a stray Fridge tick on a
  // delivery nobody matched. The barcode sticker still ticks at scan time,
  // because barcode scanning happens on the delivery already on screen.

  // Client-side matching against IDB
  const beforeMatch = Date.now();
  const matchResult = await matchPatientFromIDB(extractedData, {
    appUser,
    activePickupStoreIds: activePickupStoreIds || [],
    nearestStoreId: nearestStoreId || null,
  });
  // Carry the label's fridge mark to whoever consumes the result.
  if (matchResult) matchResult.fridge = extractedData.fridge === true;
  timings.matchMs = Date.now() - beforeMatch;
  timings.totalMs = Date.now() - startedAt;
  console.log('[scanPrescriptionLabel] timings:', timings);

  return matchResult;
};

export const handlePrescriptionScanResult = async ({
  result,
  onCreatePatient,
  handlePatientSelect,
  setScanMatches,
  setShowMatchPopup,
  setExtractedData,
  setIsPatientFormOpen
}) => {
  if (result.error) {
    throw new Error(result.error);
  }

  setExtractedData(result.extractedData);

  const fridgeOption = { fridge: result.fridge === true || result.extractedData?.fridge === true };

  if (result.exactMatches && result.exactMatches.length === 1) {
    await handlePatientSelect(result.exactMatches[0].patient, false, fridgeOption);
    return;
  }

  if (result.exactMatches && result.exactMatches.length > 1) {
    setScanMatches(result.exactMatches);
    setShowMatchPopup(true);
    return;
  }

  if (result.matches && result.matches.length > 0) {
    setScanMatches(result.matches);
    setShowMatchPopup(true);
    return;
  }

  if (onCreatePatient) {
    const newPatientData = {
      full_name: result.extractedData.patient_name,
      address: result.extractedData.street_address,
      phone: result.extractedData.phone_number,
      _isNew: true
    };

    setIsPatientFormOpen(true);
    onCreatePatient((createdPatient) => {
      setIsPatientFormOpen(false);
      handlePatientSelect({
        ...createdPatient,
        ...newPatientData
      }, true, fridgeOption);
    }, newPatientData);
  }
};

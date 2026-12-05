/*
 * apply.js - logic for the public application form (apply.html).
 * Records audio with MediaRecorder (works in Chrome, Edge, Safari, Firefox) and, where the
 * browser supports it, shows a live transcript with the Web Speech API (Chrome/Edge; Safari
 * only when Siri is enabled). If there is no transcript, the "about you" box becomes required,
 * so the AI always has some text from the candidate.
 */
(async function () {
  const $ = (id) => document.getElementById(id);
  const D = window.SCHOOL_DATA;
  const MAX_SECONDS = 60;

  await App.api.init();
  $("school-line").textContent = `${D.school.name} · ${D.school.city}`;
  if (App.api.mode === "trial") {
    $("mode-note").append(App.notice("Trial mode: this form saves applications in this browser only (no server connected).", "amber"));
  }

  // Role picker (pre-selected from ?opening=OP1)
  const wanted = new URLSearchParams(location.search).get("opening");
  D.openings.filter((o) => o.status === "Open").forEach((o) => {
    $("openingId").append(App.h("option", { value: o.id, selected: o.id === wanted }, o.title));
  });
  const setTitle = () => { $("role-title").textContent = App.opening($("openingId").value).title; };
  $("openingId").addEventListener("change", setTitle);
  setTitle();

  // ---------------- fill in the form from the CV ----------------
  // Live mode: the server's narrow /api/cv-autofill route (fixed prompt, limits, key stays on the server).
  // Trial mode: only if this browser has an API key saved in Settings (e.g. a demo); otherwise skipped.
  const FIELDS = ["name", "email", "phone", "qualification", "currentSchool", "experienceYears", "bEd"];
  const HIGHLIGHT = "#fff8db";
  let cvToken = 0, cvReading = false;
  const cvStatus = (node) => $("cv-status").replaceChildren(...(node ? [node] : []));

  function canAutofill() {
    return App.api.mode === "live" ? App.api.serverAi : Boolean(App.store.get("apiKey", ""));
  }
  if (!canAutofill()) $("cv-hint").textContent = "";

  async function readCv(file) {
    if (App.api.mode === "live") {
      const r = await fetch("api/cv-autofill", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cv: await App.toBase64(file) }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Could not read the CV.");
      return j.fields || {};
    }
    const answer = await App.ai({ system: CvAutofill.SYSTEM, prompt: CvAutofill.PROMPT, pdf: await App.toBase64(file), maxTokens: 800 });
    return CvAutofill.clean(CvAutofill.parse(answer));
  }

  /** Fill only boxes the applicant hasn't filled; highlight what we filled. */
  function fill(fields) {
    let filled = 0;
    for (const id of FIELDS) {
      const el = $(id), v = fields[id];
      if (v === undefined || v === null || v === "") continue;
      if (id === "bEd") {
        if (v !== true || el.checked) continue;
        el.checked = true;
        el.parentElement.style.background = HIGHLIGHT;
      } else {
        const empty = id === "experienceYears" ? el.value === "" || Number(el.value) === 0 : !el.value.trim();
        if (!empty || (id === "experienceYears" && !v)) continue;
        el.value = v;
        el.style.background = HIGHLIGHT;
      }
      el.title = "Filled in from your CV. Please check.";
      filled++;
    }
    return filled;
  }
  // Once the applicant edits a box, it's theirs: remove the highlight.
  FIELDS.forEach((id) => $(id).addEventListener(id === "bEd" ? "change" : "input", () => {
    const el = $(id);
    (id === "bEd" ? el.parentElement : el).style.background = "";
    el.removeAttribute("title");
  }));

  $("cv").addEventListener("change", async () => {
    const file = $("cv").files[0];
    const token = ++cvToken;
    cvStatus(null);
    if (!file) return;
    if (!/pdf$/i.test(file.type || file.name)) return cvStatus(App.notice("Please upload your CV as a PDF.", "red"));
    if (file.size > CvAutofill.MAX_BYTES) return cvStatus(App.notice("Your CV is larger than 5 MB. Please upload a smaller PDF.", "red"));
    if (!canAutofill()) return;

    cvReading = true;
    $("submit-btn").disabled = true;
    cvStatus(App.notice("Reading your CV… (this takes a few seconds)", "blue"));
    try {
      const fields = await readCv(file);
      if (token !== cvToken) return; // a different file was chosen meanwhile
      const n = fill(fields);
      cvStatus(n
        ? App.notice(`We filled in ${n} detail${n > 1 ? "s" : ""} from your CV (highlighted in yellow). Please check each one and correct anything that's wrong.`, "green")
        : App.notice("We read your CV but had nothing new to fill in. Please check the form yourself.", "blue"));
    } catch {
      if (token === cvToken) cvStatus(App.notice("We couldn't read your CV automatically. Please fill in the form yourself. Your CV will still be attached.", "amber"));
    } finally {
      if (token === cvToken) { cvReading = false; $("submit-btn").disabled = false; }
    }
  });

  // ---------------- recording + live transcript ----------------
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let speechWorks = Boolean(SR);
  let mediaRecorder, stream, chunks = [], recording = null, timer, seconds = 0;
  let recognizer, finalText = "", isRecording = false;

  function updateAboutRequirement() {
    const needAbout = !finalText.trim();
    $("about-req").textContent = needAbout ? "(required: 3–4 lines, since we don't have a transcript)" : "(optional)";
  }
  updateAboutRequirement();

  if (!window.MediaRecorder || !navigator.mediaDevices) {
    $("recorder").replaceChildren(App.notice("Recording isn't supported in this browser. Please write a few lines about yourself below instead.", "amber"));
  } else if (!speechWorks) {
    $("rec-hint").textContent = "Your recording will be saved. Live transcript isn't available in this browser, so please also write a few lines below.";
  }

  function pickMime() {
    const types = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/aac"];
    return types.find((t) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || "";
  }

  function startRecognition() {
    if (!speechWorks) return;
    try {
      recognizer = new SR();
      recognizer.lang = "en-IN";
      recognizer.continuous = true;
      recognizer.interimResults = true;
      recognizer.onresult = (e) => {
        let interim = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) finalText += e.results[i][0].transcript + " ";
          else interim += e.results[i][0].transcript;
        }
        $("rec-transcript").replaceChildren(finalText, App.h("span", { class: "interim" }, interim));
        updateAboutRequirement();
      };
      recognizer.onerror = (e) => {
        if (e.error === "no-speech" || e.error === "aborted") return;
        speechWorks = false;
        if (!finalText.trim()) $("rec-transcript").hidden = true;
        $("rec-hint").textContent = "Live transcript stopped working (on Safari, Siri must be switched on). Your recording is still saved; please also write a few lines below.";
        updateAboutRequirement();
      };
      // Chrome stops listening after a pause; restart while we're still recording
      recognizer.onend = () => { if (isRecording && speechWorks) { try { recognizer.start(); } catch { /* already started */ } } };
      recognizer.start();
      $("rec-transcript").hidden = false;
    } catch {
      speechWorks = false;
    }
  }

  $("rec-start").addEventListener("click", async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      $("rec-status").textContent = "Microphone permission was blocked. Allow it in the browser's address bar and try again.";
      return;
    }
    const mime = pickMime();
    mediaRecorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    chunks = [];
    finalText = "";
    $("rec-transcript").textContent = "";
    mediaRecorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    mediaRecorder.onstop = () => {
      const blob = new Blob(chunks, { type: mediaRecorder.mimeType || mime || "audio/webm" });
      recording = { blob, seconds };
      $("rec-audio").src = URL.createObjectURL(blob);
      $("rec-audio").hidden = false;
      stream.getTracks().forEach((t) => t.stop());
      $("rec-status").textContent = `Saved ${seconds}s recording. Play it back, or record again.`;
      $("rec-start").textContent = "🎙️ Record again";
      updateAboutRequirement();
    };
    mediaRecorder.start();
    isRecording = true;
    startRecognition();
    seconds = 0;
    $("rec-start").disabled = true;
    $("rec-stop").disabled = false;
    $("rec-audio").hidden = true;
    const tick = () => { $("rec-status").replaceChildren(App.h("span", { class: "rec-dot" }), `Recording… ${seconds}s / ${MAX_SECONDS}s`); };
    tick();
    timer = setInterval(() => { seconds++; tick(); if (seconds >= MAX_SECONDS) stop(); }, 1000);
  });

  function stop() {
    if (!isRecording) return;
    isRecording = false;
    clearInterval(timer);
    try { recognizer && recognizer.stop(); } catch { /* ignore */ }
    mediaRecorder.stop();
    $("rec-start").disabled = false;
    $("rec-stop").disabled = true;
  }
  $("rec-stop").addEventListener("click", stop);

  // ---------------- submit ----------------
  $("apply-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = (msg) => $("form-error").replaceChildren(App.notice(msg, "red"));
    const v = (id) => $(id).value.trim();
    if (isRecording) return err("Please stop the recording first.");
    if (cvReading) return err("Please wait a moment: we're still reading your CV.");
    if (!v("name") || !v("email")) return err("Please fill in your name and email.");
    if (!/^\S+@\S+\.\S+$/.test(v("email"))) return err("Please check your email address.");
    const cvFile = $("cv").files[0];
    if (cvFile && cvFile.size > 5 * 1024 * 1024) return err("Your CV is larger than 5 MB. Please upload a smaller PDF.");
    if (cvFile && !/pdf$/i.test(cvFile.type || cvFile.name)) return err("Please upload your CV as a PDF.");
    if (!finalText.trim() && v("aboutMe").length < 40) return err("Please write 3–4 lines about yourself (we don't have a transcript of your recording).");
    if (!$("consent").checked) return err("Please tick the consent box.");

    $("submit-btn").disabled = true;
    $("submit-btn").textContent = "Submitting…";
    try {
      await App.api.apply({
        openingId: v("openingId"), name: v("name"), email: v("email"), phone: v("phone"),
        experienceYears: Number(v("experienceYears")) || 0, qualification: v("qualification"),
        currentSchool: v("currentSchool"), bEd: $("bEd").checked, aboutMe: v("aboutMe"), transcript: finalText.trim(),
        cv: cvFile ? { name: cvFile.name, type: "application/pdf", data: await App.toBase64(cvFile) } : null,
        recording: recording ? { type: recording.blob.type, data: await App.toBase64(recording.blob), seconds: recording.seconds } : null,
      });
      $("apply-form").hidden = true;
      $("thanks").hidden = false;
      window.scrollTo(0, 0);
    } catch (ex) {
      err("Sorry, something went wrong: " + ex.message);
      $("submit-btn").disabled = false;
      $("submit-btn").textContent = "Submit application";
    }
  });
})();

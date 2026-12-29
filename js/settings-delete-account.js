/**
 * Settings → "Hapus & blokir akun saya".
 *
 * The page owns the consequence text, the contract and the typed-confirmation phrase; this owns the request and
 * the signature. Nothing here decides whether an account may be removed — the server does, and it validates the
 * phrase and the contract against the same versions, so a stray click or a replayed request cannot remove one.
 *
 * The signature is stored as a **path**, not an image. A gesture is roughly 100-300 samples and encodes to under a
 * kilobyte, against tens of kilobytes for any raster, and this row is kept for years in a database with a hard
 * 500 MB ceiling. It is also the raw gesture rather than a downsampled picture of it, and it can be re-rendered at
 * any size later. See `scripts/render-signature.mjs` for the reader.
 */
(function () {
  var form = document.getElementById("fr-delete-form");
  if (!form) return;

  var phrase = form.getAttribute("data-confirm-phrase") || "";
  var input = document.getElementById("fr-delete-confirm");
  var ack = document.getElementById("fr-delete-ack");
  var submit = document.getElementById("fr-delete-submit");
  var status = document.getElementById("fr-delete-status");
  var consequences = document.getElementById("fr-delete-consequences");
  var contract = document.getElementById("fr-delete-contract");
  var nameInput = document.getElementById("fr-signer-name");
  var canvas = document.getElementById("fr-signature-pad");
  var clearButton = document.getElementById("fr-signature-clear");

  var acknowledgementVersion = (consequences && consequences.getAttribute("data-acknowledgement-version")) || "";
  var contractVersion = (contract && contract.getAttribute("data-contract-version")) || "";

  if (!input || !ack || !submit || !status || !nameInput || !canvas) return;

  // --- signature pad -------------------------------------------------------------------
  // Bounded on purpose: the payload cap in the schema is 8 KB, and a signature that needs more than this many
  // points is not more recognisable, only larger.
  var MAX_POINTS = 512;
  var MIN_DISTANCE = 1.5;

  var points = [];
  var drawing = false;
  var overflowed = false;
  var lastX = null;
  var lastY = null;
  var cssWidth = 1;
  var cssHeight = 1;
  var ctx = canvas.getContext("2d");

  function clampInt16(value) {
    return Math.max(-32768, Math.min(32767, value));
  }

  function initPad() {
    var rect = canvas.getBoundingClientRect();
    cssWidth = Math.max(1, Math.min(2000, Math.round(rect.width || 1)));
    cssHeight = Math.max(1, Math.min(2000, Math.round(rect.height || 1)));
    var ratio = Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
    canvas.width = Math.round(cssWidth * ratio);
    canvas.height = Math.round(cssHeight * ratio);
    ctx = canvas.getContext("2d");
    ctx.scale(ratio, ratio);
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#111";
  }

  function resetPadState() {
    points = [];
    drawing = false;
    overflowed = false;
    lastX = null;
    lastY = null;
    if (ctx.clearRect) ctx.clearRect(0, 0, cssWidth, cssHeight);
  }

  function clearPad() {
    resetPadState();
    setStatus("", true);
    refresh();
  }

  function addPoint(event) {
    if (overflowed) return;
    var rect = canvas.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return;
    // Map pointer coordinates back into the canvas dimensions captured at init, so a CSS resize after signing
    // cannot stretch new points outside the dimensions stored in the payload.
    var x = Math.max(
      0,
      Math.min(cssWidth - 1, Math.round((event.clientX - rect.left) * (cssWidth / rect.width)))
    );
    var y = Math.max(
      0,
      Math.min(cssHeight - 1, Math.round((event.clientY - rect.top) * (cssHeight / rect.height)))
    );

    if (lastX !== null) {
      var dx = x - lastX;
      var dy = y - lastY;
      // Simplify: a scribble does not need 60 Hz fidelity, and dropping near-duplicate samples is most of what
      // keeps the stored payload small without changing how the signature looks.
      if (dx * dx + dy * dy < MIN_DISTANCE * MIN_DISTANCE) return;
    }
    if (points.length >= MAX_POINTS) {
      // Never truncate silently: a shortened gesture would look signed while missing its tail.
      overflowed = true;
      setStatus(
        "Tanda tangan terlalu panjang untuk disimpan. Kosongkan kanvas lalu tanda tangani ulang dengan gerakan lebih singkat.",
        false
      );
      refresh();
      return;
    }

    if (lastX !== null) {
      ctx.beginPath();
      ctx.moveTo(lastX, lastY);
      ctx.lineTo(x, y);
      ctx.stroke();
    }

    points.push([x, y]);
    lastX = x;
    lastY = y;
    refresh();
  }

  canvas.addEventListener("pointerdown", function (event) {
    if (drawing) {
      event.preventDefault();
      return;
    }
    if (points.length > 0 && lastX === null) {
      // A new stroke after a finished one is a second gesture. Joining it onto the first would fabricate a line
      // the person never drew, so the pad is emptied and the person signs again as one continuous stroke.
      resetPadState();
      setStatus("Tanda tangan sebelumnya terputus. Silakan tanda tangani ulang dalam satu gerakan bersambung.", false);
      refresh();
    }
    drawing = true;
    lastX = null;
    lastY = null;
    if (canvas.setPointerCapture) canvas.setPointerCapture(event.pointerId);
    addPoint(event);
    event.preventDefault();
  });

  canvas.addEventListener("pointermove", function (event) {
    if (!drawing) return;
    addPoint(event);
    event.preventDefault();
  });

  function endStroke() {
    drawing = false;
    lastX = null;
    lastY = null;
  }
  canvas.addEventListener("pointerup", endStroke);
  canvas.addEventListener("pointercancel", endStroke);
  canvas.addEventListener("pointerleave", endStroke);

  if (clearButton) {
    clearButton.addEventListener("click", function () {
      clearPad();
    });
  }

  function bytesToBase64(bytes) {
    var binary = "";
    for (var index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
    return btoa(binary);
  }

  /**
   * `path/v1`: the canvas size, then each point as a signed 16-bit delta from the previous one.
   *
   * Self-describing on purpose — the canvas dimensions travel with the points, so the renderer does not have to
   * know what the layout was on the day it was signed, and a later redesign cannot silently distort old records.
   */
  function encodePath() {
    if (cssWidth < 1 || cssWidth > 2000 || cssHeight < 1 || cssHeight > 2000) return null;
    if (points.length < 2 || points.length > MAX_POINTS) return null;
    var buffer = new ArrayBuffer(4 + points.length * 4);
    var view = new DataView(buffer);
    view.setInt16(0, cssWidth, true);
    view.setInt16(2, cssHeight, true);

    var offset = 4;
    var previousX = 0;
    var previousY = 0;
    for (var index = 0; index < points.length; index += 1) {
      // Clamped because a delta outside a signed 16-bit range would wrap, and the renderer would draw a stroke
      // clean across the page. Unreachable at these canvas sizes, which is exactly why it must not be assumed.
      var dx = clampInt16(points[index][0] - previousX);
      var dy = clampInt16(points[index][1] - previousY);
      view.setInt16(offset, dx, true);
      view.setInt16(offset + 2, dy, true);
      offset += 4;
      previousX += dx;
      previousY += dy;
    }

    return {
      format: "path/v1",
      payload: bytesToBase64(new Uint8Array(buffer)),
      pointCount: points.length
    };
  }

  function encodeSignature() {
    // Raster evidence is never produced or uploaded: the server refuses it, and an unexpected encoding problem is
    // surfaced as a typed redraw message with the account untouched instead of falling back to an image.
    try {
      return encodePath();
    } catch (error) {
      return null;
    }
  }

  // --- gating -------------------------------------------------------------------------
  function refresh() {
    // Pointerdown alone is not a signature; at least one visible segment (two points) is required.
    var signed = !overflowed && points.length >= 2;
    var named = nameInput.value.trim().length >= 3;
    submit.disabled = !(signed && named && input.value.trim() === phrase && ack.checked);
  }

  input.addEventListener("input", refresh);
  ack.addEventListener("change", refresh);
  nameInput.addEventListener("input", refresh);

  initPad();
  refresh();
  window.addEventListener("resize", function () {
    // The payload carries its own dimensions, so a resize after signing does not corrupt the evidence. Re-sizing
    // the canvas would only clear it, which is why this deliberately does not.
  });

  // The account result, the media files and the public pages finish at different times, so each gets its own line.
  // Deleting the data on this site says nothing about the sign-in provider, and no line here claims it.
  function followUp(result) {
    var lines = [];
    var media = {
      pending: "Berkas media: " + result.cleanupPending + " berkas masih menunggu dibersihkan.",
      complete: "Berkas media: pembersihan selesai.",
      none: "Berkas media: tidak ada yang perlu dibersihkan.",
      unknown: "Berkas media: status pembersihan belum bisa dipastikan."
    }[result.media];
    var pages = {
      pending: "Halaman publik: " + result.pagesPending + " pencabutan masih menunggu terbit ulang.",
      complete: "Halaman publik: pencabutan sudah diterbitkan.",
      none: "Halaman publik: tidak ada pencabutan yang menunggu.",
      unknown: "Halaman publik: status pencabutan belum bisa dipastikan."
    }[result.pages];
    if (media) lines.push(media);
    if (pages) lines.push(pages);
    return lines;
  }

  function setStatus(message, ok) {
    status.textContent = message || "";
    status.style.color = ok ? "#1c7a3d" : "#cf322e";
  }

  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    if (submit.disabled) return;

    submit.disabled = true;
    setStatus("Memproses...", true);

    try {
      if (!window.FranchiseAuth || !window.FranchiseFetch) {
        throw new Error("Runtime login belum siap. Muat ulang halaman lalu coba lagi.");
      }

      await window.FranchiseAuth.init();
      var headers = await window.FranchiseAuth.getAuthHeaders();
      var signature = encodeSignature();
      if (!signature || signature.format !== "path/v1" || !signature.payload) {
        setStatus(
          "Tanda tangan belum bisa diproses. Kosongkan kanvas lalu tanda tangani ulang dalam satu gerakan.",
          false
        );
        return;
      }

      var body = {
        action: "delete_account",
        confirm: input.value.trim(),
        acknowledgement_version: acknowledgementVersion,
        contract_version: contractVersion,
        signer_full_name: nameInput.value.trim(),
        signature_format: signature.format,
        signature_payload: signature.payload,
        signature_point_count: signature.pointCount
      };

      var response = await fetch("/profile-data", {
        method: "POST",
        headers: Object.assign({ "Content-Type": "application/json" }, headers),
        body: JSON.stringify(body)
      });

      var result = await window.FranchiseFetch.readJson(response, "Permintaan gagal diproses.");

      // The server owns the wording: only it knows whether the account was actually blocked and erased.
      var message = result && result.message ? result.message : "Permintaan Anda sudah dicatat.";
      if (result && result.success) message = [message].concat(followUp(result)).join("\n");
      status.style.whiteSpace = "pre-line";
      setStatus(message, Boolean(result && result.success));

      if (result && result.success) {
        input.value = "";
        ack.checked = false;
      }
    } catch (error) {
      // readJson raises with the server's message, which is the useful part.
      setStatus((error && error.message) || "Permintaan gagal diproses.", false);
    } finally {
      refresh();
    }
  });
})();

(() => {
  var __create = Object.create;
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __getProtoOf = Object.getPrototypeOf;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x, {
    get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
  }) : x)(function(x) {
    if (typeof require !== "undefined") return require.apply(this, arguments);
    throw Error('Dynamic require of "' + x + '" is not supported');
  });
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
    // If the importer is in node compatibility mode or this is not an ESM
    // file that has been converted to a CommonJS file using a Babel-
    // compatible transform (i.e. "__esModule" has not been set), then set
    // "default" to the CommonJS "module.exports" for node compatibility.
    isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
    mod
  ));

  // src/client/fastboot.js
  var textEncoder = new TextEncoder();
  var textDecoder = new TextDecoder();
  var FASTBOOT_RESPONSE_BYTES = 256;
  var USB_TIMEOUT_MS = 1e4;
  var USB_DATA_TIMEOUT_MS = 3e4;
  var USB_UNLOCK_TIMEOUT_MS = 12e4;
  var STALLED_MESSAGE = "The phone stopped responding over USB. Reconnect it in Fastboot mode and try again.";
  function usbTimeoutError(message) {
    return Object.assign(new Error(message), { name: "TimeoutError" });
  }
  async function withUsbTimeout(task, timeoutMs, message) {
    if (!timeoutMs) return task;
    let timer;
    try {
      return await Promise.race([
        task,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(usbTimeoutError(message)), timeoutMs);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  function findFastbootInterface(device) {
    const configurations = device.configurations?.length ? device.configurations : [device.configuration].filter(Boolean);
    for (const configuration of configurations) {
      for (const iface of configuration.interfaces) {
        for (const alternate of iface.alternates) {
          if (alternate.interfaceClass !== 255 || alternate.interfaceSubclass !== 66 || alternate.interfaceProtocol !== 3) continue;
          const bulkIn = alternate.endpoints.find((endpoint) => endpoint.direction === "in" && endpoint.type === "bulk");
          const bulkOut = alternate.endpoints.find((endpoint) => endpoint.direction === "out" && endpoint.type === "bulk");
          if (bulkIn && bulkOut) return { configuration, iface, alternate, bulkIn, bulkOut };
        }
      }
    }
    return null;
  }
  async function openFastboot(device) {
    const endpoints = findFastbootInterface(device);
    if (!endpoints) throw new Error("This phone is not exposing a Fastboot interface. If Android is running, use Reboot to Fastboot (ADB) with USB debugging enabled. Once FASTBOOT appears, use Connect Fastboot.");
    if (!device.opened) await device.open();
    if (device.configuration?.configurationValue !== endpoints.configuration.configurationValue) {
      await device.selectConfiguration(endpoints.configuration.configurationValue);
    }
    await device.claimInterface(endpoints.iface.interfaceNumber);
    if (endpoints.iface.alternate?.alternateSetting !== endpoints.alternate.alternateSetting) {
      await device.selectAlternateInterface(endpoints.iface.interfaceNumber, endpoints.alternate.alternateSetting);
    }
    return {
      iface: endpoints.iface.interfaceNumber,
      link: {
        device,
        inEndpoint: endpoints.bulkIn.endpointNumber,
        outEndpoint: endpoints.bulkOut.endpointNumber,
        outPacketSize: endpoints.bulkOut.packetSize || 64
      }
    };
  }
  async function readPackets(device, endpoint) {
    const infos = [];
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const result = await device.transferIn(endpoint, FASTBOOT_RESPONSE_BYTES);
      if (result.status !== "ok" || !result.data) throw new Error(`Fastboot USB read failed (${result.status}).`);
      const packet = textDecoder.decode(new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength));
      const code = packet.slice(0, 4);
      const value = packet.slice(4).trim();
      if (code === "INFO") {
        if (value) infos.push(value);
        continue;
      }
      if (code === "OKAY" || code === "FAIL" || code === "DATA") return { code, value, infos };
    }
    throw new Error("Fastboot did not finish its response in time.");
  }
  function readResponse(link, { timeoutMs = USB_TIMEOUT_MS } = {}) {
    return withUsbTimeout(readPackets(link.device, link.inEndpoint), timeoutMs, STALLED_MESSAGE);
  }
  async function transferOut(link, bytes, description, { timeoutMs = USB_TIMEOUT_MS } = {}) {
    let transfer;
    try {
      transfer = await withUsbTimeout(
        link.device.transferOut(link.outEndpoint, bytes),
        timeoutMs,
        `${description} timed out. Reconnect the phone in Fastboot mode and try again.`
      );
    } catch (error) {
      if (error?.name === "TimeoutError") throw error;
      throw new Error(`${description} failed: ${error.message || "USB transfer error"}`);
    }
    if (transfer.status !== "ok") throw new Error(`${description} failed (USB status: ${transfer.status}).`);
    if (transfer.bytesWritten !== bytes.byteLength) {
      throw new Error(`${description} was incomplete: wrote ${transfer.bytesWritten} of ${bytes.byteLength} bytes.`);
    }
  }
  function writeCommand(link, command2, description = `Fastboot command "${command2}"`, options) {
    return transferOut(link, textEncoder.encode(command2), description, options);
  }
  async function command(link, text, description) {
    await writeCommand(link, text, description);
    return readResponse(link);
  }
  async function getvar(link, key) {
    const result = await command(link, `getvar:${key}`);
    return result.code === "FAIL" ? null : result.value;
  }
  function extractDeviceToken(response) {
    const lines = [...response.infos || [], response.value || ""];
    const labeledParts = lines.flatMap(
      (line) => [...String(line).matchAll(/token\s*:\s*([A-Za-z0-9+/=_:.-]+)/gi)].map((match) => match[1])
    );
    if (labeledParts.length) return labeledParts.join("");
    const candidates = lines.flatMap((line) => line.match(/[A-Za-z0-9+/=_:.-]{8,}/g) || []);
    return candidates.sort((left, right) => right.length - left.length)[0] || "";
  }
  async function getDeviceToken(link) {
    let result = await command(link, "oem get_token");
    let token = result.code === "FAIL" ? "" : extractDeviceToken(result);
    if (token) return token;
    result = await command(link, "getvar:token");
    token = result.code === "FAIL" ? "" : extractDeviceToken(result);
    if (!token) throw new Error("Fastboot did not return a device token for Xiaomi\u2019s authorization request.");
    return token;
  }
  function hexToBytes(value) {
    const clean = String(value || "").replace(/^0x/i, "").replace(/\s+/g, "");
    if (!/^(?:[0-9a-f]{2})+$/i.test(clean)) throw new Error("The Xiaomi authorization payload is invalid.");
    const bytes = new Uint8Array(clean.length / 2);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16);
    return bytes;
  }
  async function stageAuthorization(link, payload, { onSending } = {}) {
    const downloadCommand = `download:${payload.length.toString(16).padStart(8, "0")}`;
    const stage = await command(link, downloadCommand, "Starting Xiaomi authorization transfer");
    if (stage.code !== "DATA") throw new Error(stage.value || "The bootloader did not accept the Xiaomi authorization stage.");
    const expectedBytes = Number.parseInt(stage.value, 16);
    if (!Number.isFinite(expectedBytes) || expectedBytes !== payload.length) {
      throw new Error("The bootloader requested a different authorization payload size. Nothing was unlocked.");
    }
    onSending?.();
    const chunkSize = Math.max(1, Math.min(4096, Number(link.outPacketSize) || 64));
    const chunkCount = Math.ceil(payload.length / chunkSize);
    for (let offset = 0, chunkIndex = 1; offset < payload.length; offset += chunkSize, chunkIndex += 1) {
      const chunk = payload.subarray(offset, Math.min(offset + chunkSize, payload.length));
      await transferOut(link, chunk, `Authorization data packet ${chunkIndex}/${chunkCount}`);
    }
    const staged = await readResponse(link, { timeoutMs: USB_DATA_TIMEOUT_MS });
    if (staged.code !== "OKAY") throw new Error(staged.value || "The bootloader rejected the staged authorization.");
  }
  async function sendOemUnlock(link) {
    await writeCommand(link, "oem unlock", "Final unlock command USB transfer");
    return readResponse(link, { timeoutMs: USB_UNLOCK_TIMEOUT_MS });
  }

  // src/shared/md5.js
  var encoder = new TextEncoder();
  var SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  var CONSTANTS = Array.from({ length: 64 }, (_, index) => Math.floor(Math.abs(Math.sin(index + 1)) * 4294967296) >>> 0);
  function md5Hex(value) {
    const bytes = encoder.encode(value);
    const paddedLength = ((bytes.length + 8 >>> 6) + 1) * 64;
    const padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[bytes.length] = 128;
    const view = new DataView(padded.buffer);
    const bitLength = bytes.length * 8;
    view.setUint32(paddedLength - 8, bitLength >>> 0, true);
    view.setUint32(paddedLength - 4, Math.floor(bitLength / 4294967296), true);
    let a0 = 1732584193;
    let b0 = 4023233417;
    let c0 = 2562383102;
    let d0 = 271733878;
    for (let offset = 0; offset < paddedLength; offset += 64) {
      const words = Array.from({ length: 16 }, (_, index) => view.getUint32(offset + index * 4, true));
      let a = a0;
      let b = b0;
      let c = c0;
      let d = d0;
      for (let index = 0; index < 64; index += 1) {
        let f;
        let wordIndex;
        let shiftIndex;
        if (index < 16) {
          f = b & c | ~b & d;
          wordIndex = index;
          shiftIndex = index % 4;
        } else if (index < 32) {
          f = d & b | ~d & c;
          wordIndex = (5 * index + 1) % 16;
          shiftIndex = 4 + index % 4;
        } else if (index < 48) {
          f = b ^ c ^ d;
          wordIndex = (3 * index + 5) % 16;
          shiftIndex = 8 + index % 4;
        } else {
          f = c ^ (b | ~d);
          wordIndex = 7 * index % 16;
          shiftIndex = 12 + index % 4;
        }
        const sum = a + f + CONSTANTS[index] + words[wordIndex] | 0;
        const amount = SHIFTS[shiftIndex];
        const rotated = sum << amount | sum >>> 32 - amount;
        const previousD = d;
        d = c;
        c = b;
        b = b + rotated | 0;
        a = previousD;
      }
      a0 = a0 + a | 0;
      b0 = b0 + b | 0;
      c0 = c0 + c | 0;
      d0 = d0 + d | 0;
    }
    return [a0, b0, c0, d0].flatMap((word) => [word & 255, word >>> 8 & 255, word >>> 16 & 255, word >>> 24 & 255]).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  // src/client/platform.js
  function detectPlatform({ userAgent = "", platform = "", maxTouchPoints = 0, hasWebUsb = false, secure = true } = {}) {
    const ua = String(userAgent);
    let os = "other";
    if (/iPhone|iPad|iPod/i.test(ua) || /Macintosh/i.test(ua) && maxTouchPoints > 1) os = "ios";
    else if (/Android/i.test(ua)) os = "android";
    else if (/CrOS/i.test(ua)) os = "chromeos";
    else if (/Windows/i.test(ua) || /^Win/i.test(platform)) os = "windows";
    else if (/Macintosh|Mac OS X/i.test(ua)) os = "mac";
    else if (/Linux|X11/i.test(ua)) os = "linux";
    return { os, desktop: ["windows", "mac", "linux", "chromeos"].includes(os), webUsb: Boolean(hasWebUsb && secure), secure: Boolean(secure) };
  }
  var OPEN_ELSEWHERE = "Open this page in Chrome on an Android phone (connected to the target with an OTG adapter) or in Chrome or Edge on a computer.";
  function platformGuidance(platform) {
    const { os, desktop, webUsb, secure } = platform;
    const cable = desktop ? { title: "USB cable", detail: "This computer \u2192 target phone" } : { title: "USB OTG connection", detail: "Host phone \u2192 target phone" };
    if (os === "ios") {
      return {
        ready: false,
        cable,
        check: "iPhone and iPad can\u2019t use USB here",
        hint: "USB unlocking isn\u2019t possible from an iPhone or iPad.",
        message: { tone: "error", text: `iPhone and iPad can\u2019t unlock another phone over USB: every iOS browser lacks WebUSB, and iPhones can\u2019t control a phone through a cable. ${OPEN_ELSEWHERE} A Xiaomi sign-in made here stays on this device, so sign in on the device you\u2019ll unlock from.` }
      };
    }
    if (!secure) {
      return {
        ready: false,
        cable,
        check: "Needs a secure (HTTPS) page",
        hint: "WebUSB only works on HTTPS pages (or localhost during development).",
        message: { tone: "error", text: "This page isn\u2019t loaded over HTTPS, so the browser blocks USB access. Open the https:// address of this site." }
      };
    }
    if (!webUsb) {
      const browser = desktop ? "Chrome or Edge" : "Chrome";
      return {
        ready: false,
        cable,
        check: `Use ${browser} for WebUSB`,
        hint: `This browser has no WebUSB. Open this page in ${browser}.`,
        message: { tone: "error", text: desktop ? "This browser can\u2019t access USB devices (Firefox and Safari don\u2019t support WebUSB). Open this page in Chrome or Edge on this computer." : "This browser can\u2019t access USB devices. Open this page in Chrome on this phone; Firefox doesn\u2019t support WebUSB, and other browsers vary." }
      };
    }
    const notes = {
      android: "Use a USB OTG adapter or a USB-C data cable. Allow USB access each time Chrome asks.",
      windows: "Phone not found? Install the Google USB Driver, or use Zadig to set WinUSB, and close Mi Unlock and Mi Flash.",
      mac: "No driver is needed. Close any adb or fastboot programs first.",
      linux: "Add a udev rule for Xiaomi (2717) and Google (18d1) devices, and run adb kill-server first.",
      chromeos: "Keep the phone in Chrome, not the Linux container."
    };
    return {
      ready: true,
      cable,
      check: desktop ? "Available in this browser (PC mode)" : "Available in this secure browser",
      hint: notes[os] || null,
      message: null
    };
  }

  // src/client/app.js
  function startApp() {
    const el = (selector) => document.querySelector(selector);
    const apiOrigin = document.querySelector('meta[name="miunlock-api-origin"]')?.content || window.location.origin;
    const connectButton = el("#connect-button");
    const refreshButton = el("#refresh-button");
    const loginButton = el("#login-button");
    const prepareButton = el("#prepare-button");
    const requestTokenButton = el("#request-token-button");
    const unlockButton = el("#unlock-button");
    const disconnectButton = el("#disconnect-button");
    const rebootBootloaderButton = el("#reboot-bootloader-button");
    const rebootSystemButton = el("#reboot-system-button");
    const cancelRebootButton = el("#cancel-reboot-button");
    const rebootFeedback = el("#reboot-feedback");
    const statusBox = el("#session-status");
    const statusTitle = el("#status-title");
    const browserCheck = el("#browser-check");
    const browserItem = document.querySelector('[data-check="browser"]');
    const fastbootItem = document.querySelector('[data-check="fastboot"]');
    const cableTitle = el("#cable-title");
    const cableCheck = el("#cable-check");
    const deviceName = el("#device-name");
    const deviceDetail = el("#device-detail");
    const summaryLabel = el("#summary-label");
    const deviceCode = el("#device-code");
    const bootloaderState = el("#bootloader-state");
    const usbState = el("#usb-state");
    const authState = el("#auth-state");
    const message = el("#inline-message");
    const controlHint = el("#control-hint");
    const flowPanel = el("#unlock-flow");
    const flowIndex = el("#flow-index");
    const flowTitle = el("#flow-title");
    const flowCopy = el("#flow-copy");
    const flowStateTag = el("#flow-state-tag");
    const accountAuthPanel = el("#account-auth-panel");
    const accountLoginForm = el("#account-login-form");
    const accountStepUser = el("#account-step-user");
    const accountStepPassword = el("#account-step-password");
    const accountIdInput = el("#account-id-input");
    const accountIdPreview = el("#account-id-preview");
    const accountPasswordInput = el("#account-password-input");
    const accountVerification = el("#account-verification");
    const verificationMethods = el("#verification-methods");
    const phoneMethodOption = el("#phone-method-option");
    const emailMethodOption = el("#email-method-option");
    const verificationCopy = el("#verification-copy");
    const sendCodeButton = el("#send-code-button");
    const authCodeEntry = el("#auth-code-entry");
    const verificationCodeInput = el("#verification-code-input");
    const captchaPanel = el("#auth-captcha");
    const captchaImage = el("#captcha-image");
    const captchaCodeInput = el("#captcha-code-input");
    const authFeedback = el("#auth-feedback");
    const accountResetButton = el("#account-reset-button");
    const authLoginTabs = el("#auth-login-tabs");
    const passwordLoginTab = el("#password-login-tab");
    const qrLoginTab = el("#qr-login-tab");
    const authIntro = el("#auth-intro");
    const qrAuthPanel = el("#qr-auth-panel");
    const qrCodeFrame = el("#qr-code-frame");
    const qrLoginImage = el("#qr-login-image");
    const qrCodePlaceholder = el("#qr-code-placeholder");
    const qrLoginStatus = el("#qr-login-status");
    const qrLoginExpiry = el("#qr-login-expiry");
    const qrRefreshButton = el("#qr-refresh-button");
    const eligibilityPanel = el("#eligibility-panel");
    const serverNotice = el("#server-notice");
    const unlockReadyPanel = el("#unlock-ready-panel");
    const backupConfirm = el("#backup-confirm");
    const unlockConfirm = el("#unlock-confirm");
    const state = {
      device: null,
      iface: null,
      inEndpoint: null,
      outEndpoint: null,
      outPacketSize: 64,
      busy: false,
      product: null,
      unlocked: null,
      authSession: null,
      loginSession: null,
      authMethod: "password",
      qrSession: null,
      qrExpiresAt: 0,
      accountUser: "",
      unlockSession: null,
      encryptData: null,
      unlockAccepted: false,
      finalUnlockAttempted: false,
      finalUnlockResponseReceived: false,
      reboot: null
    };
    const view = { connected: false, signedIn: false, alreadyUnlocked: false, outcome: null };
    const listeners = /* @__PURE__ */ new Set();
    const notify = () => {
      for (const listener of listeners) listener();
    };
    const controller2 = {
      snapshot: () => ({ ...view }),
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    };
    let qrGeneration = 0;
    let qrPollTimer = null;
    let qrExpiryTimer = null;
    let qrController = null;
    let qrFailures = 0;
    let adbRebootController = null;
    function updateRebootControls() {
      const supported = browserCanUseUsb();
      rebootBootloaderButton.disabled = !supported || state.busy || Boolean(state.device);
      rebootSystemButton.disabled = !supported || state.busy || !state.device;
      disconnectButton.disabled = state.busy;
      cancelRebootButton.hidden = !adbRebootController;
    }
    function setBusy(value) {
      state.busy = value;
      updateRebootControls();
    }
    function showRebootFeedback(text, tone = "info") {
      rebootFeedback.textContent = text;
      rebootFeedback.dataset.tone = tone;
      rebootFeedback.hidden = false;
    }
    function setStatus(kind, title) {
      statusBox.dataset.state = kind;
      statusTitle.textContent = title;
    }
    function showMessage(text, tone = "info") {
      message.textContent = text;
      message.dataset.tone = tone;
      message.hidden = false;
    }
    function hideMessage() {
      message.hidden = true;
      message.textContent = "";
    }
    function setFlow(step, title, copy, tag, outcome = null) {
      flowIndex.textContent = step;
      flowTitle.textContent = title;
      flowCopy.textContent = copy;
      flowStateTag.textContent = tag;
      view.outcome = outcome;
      notify();
    }
    function setUsbState(text) {
      usbState.textContent = text;
      view.connected = text === "Connected";
      notify();
    }
    function setAuthState(text) {
      authState.textContent = text;
      view.signedIn = text === "Signed in";
      notify();
    }
    function setBootloaderState(text) {
      bootloaderState.textContent = text;
      view.alreadyUnlocked = text === "Already unlocked";
      notify();
    }
    function browserCanUseUsb() {
      return window.isSecureContext && "usb" in navigator && typeof navigator.usb.requestDevice === "function";
    }
    function describeBrowserSupport() {
      const platform = detectPlatform({
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        maxTouchPoints: navigator.maxTouchPoints,
        hasWebUsb: "usb" in navigator && typeof navigator.usb?.requestDevice === "function",
        secure: window.isSecureContext
      });
      const guidance = platformGuidance(platform);
      browserItem.dataset.state = guidance.ready ? "pass" : "fail";
      browserCheck.textContent = guidance.check;
      fastbootItem.dataset.state = "idle";
      if (cableTitle) cableTitle.textContent = guidance.cable.title;
      if (cableCheck) cableCheck.textContent = guidance.cable.detail;
      if (guidance.hint) controlHint.textContent = guidance.hint;
      if (!guidance.ready) {
        connectButton.disabled = true;
        setStatus("error", "WebUSB is unavailable here");
      }
      if (guidance.message) showMessage(guidance.message.text, guidance.message.tone);
      updateRebootControls();
    }
    async function postApi(path, payload = {}, { signal } = {}) {
      const response = await fetch(new URL(path, apiOrigin), {
        method: "POST",
        cache: "no-store",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal
      });
      const responseText = await response.text();
      let result;
      try {
        result = JSON.parse(responseText);
      } catch {
        const contentType = response.headers.get("content-type") || "";
        const isHtml = /text\/html/i.test(contentType) || /^\s*<!doctype html/i.test(responseText);
        const isLocal = ["localhost", "127.0.0.1"].includes(window.location.hostname);
        if (isHtml && isLocal) {
          throw new Error("This local page is using a static server without the Xiaomi API. Open the Worker-backed preview at http://127.0.0.1:4174/#session and try again.");
        }
        throw new Error(`The sign-in service returned a non-JSON response (HTTP ${response.status}).`);
      }
      if (!response.ok || result.error) throw new Error(result.error || `Request failed (${response.status}).`);
      return result;
    }
    const usbLink = () => ({
      device: state.device,
      inEndpoint: state.inEndpoint,
      outEndpoint: state.outEndpoint,
      outPacketSize: state.outPacketSize
    });
    async function openFastboot2(device) {
      const { iface, link } = await openFastboot(device);
      state.iface = iface;
      state.inEndpoint = link.inEndpoint;
      state.outEndpoint = link.outEndpoint;
      state.outPacketSize = link.outPacketSize;
    }
    async function closeStalledUsb() {
      await closeDevice();
      state.product = null;
      state.unlocked = null;
      state.unlockSession = null;
      state.encryptData = null;
      connectButton.hidden = false;
      connectButton.disabled = !browserCanUseUsb();
      disconnectButton.hidden = true;
      refreshButton.disabled = true;
      prepareButton.disabled = true;
      requestTokenButton.disabled = true;
      unlockButton.disabled = true;
      eligibilityPanel.hidden = true;
      unlockReadyPanel.hidden = true;
      backupConfirm.checked = false;
      unlockConfirm.checked = false;
      setUsbState("Not available");
      setBootloaderState("Not checked");
      fastbootItem.dataset.state = "idle";
      controlHint.textContent = "The phone stopped responding. Reconnect it in Fastboot mode, then use Connect Fastboot.";
      updateRebootControls();
    }
    async function readProperty(key) {
      return getvar(usbLink(), key);
    }
    async function inspectDevice() {
      if (!state.device || state.busy) return;
      setBusy(true);
      refreshButton.disabled = true;
      setStatus("busy", "Reading Fastboot properties\u2026");
      hideMessage();
      state.product = null;
      state.unlocked = null;
      state.unlockSession = null;
      state.encryptData = null;
      prepareButton.disabled = true;
      unlockButton.disabled = true;
      backupConfirm.checked = false;
      unlockConfirm.checked = false;
      eligibilityPanel.hidden = true;
      unlockReadyPanel.hidden = true;
      try {
        const product = await readProperty("product");
        const unlocked = await readProperty("unlocked");
        const secure = await readProperty("secure");
        if (!product) throw new Error("Fastboot responded, but did not return a product codename.");
        state.product = product;
        state.unlocked = unlocked;
        summaryLabel.textContent = "FASTBOOT DEVICE DETECTED";
        deviceName.textContent = state.device.productName || "Xiaomi family device";
        deviceDetail.textContent = `Connected over USB${secure ? ` \xB7 secure: ${secure}` : ""}.`;
        deviceCode.textContent = product;
        const alreadyUnlocked = /^(yes|true|1)$/i.test(String(unlocked || ""));
        setBootloaderState(unlocked ? alreadyUnlocked ? "Already unlocked" : "Locked" : "Not reported");
        setUsbState("Connected");
        fastbootItem.dataset.state = "pass";
        setStatus("connected", "Fastboot device connected");
        connectButton.hidden = true;
        refreshButton.disabled = false;
        loginButton.disabled = alreadyUnlocked || Boolean(state.authSession) || !accountAuthPanel.hidden;
        loginButton.textContent = state.authSession ? "Mi account connected" : "Sign in with Xiaomi \u2197\uFE0E";
        prepareButton.disabled = alreadyUnlocked || !state.authSession;
        disconnectButton.hidden = false;
        flowPanel.hidden = alreadyUnlocked;
        if (alreadyUnlocked) {
          if (!state.authSession && state.authMethod === "qr") {
            resetAuthPanels();
            accountAuthPanel.hidden = true;
            setAuthState("Not signed in");
          }
          controlHint.textContent = "The bootloader is already unlocked.";
          showMessage(`Device identified as ${product}. Its bootloader already reports unlocked.`, "success");
        } else if (state.authSession) {
          setAuthState("Signed in");
          controlHint.textContent = "Mi account connected. Check eligibility for this Fastboot device.";
          setFlow("02", "Mi account connected", "Xiaomi sign-in succeeded. Next, ask Xiaomi whether this account can unlock the connected device.", "SIGNED IN");
          setAuthFeedback("Xiaomi sign-in completed. The Fastboot phone is connected; no unlock command has been sent.", "success");
          showMessage(`Device identified as ${product}. Your Xiaomi account is connected; the page has only read Fastboot properties so far.`, "success");
        } else if (state.authMethod === "qr" && !accountAuthPanel.hidden) {
          setAuthState(state.qrSession ? "Waiting for QR approval" : "QR sign-in ready");
          controlHint.textContent = "Finish Xiaomi QR sign-in, then check this Fastboot device\u2019s eligibility.";
          setFlow("01", "Scan to connect your Mi account", "Approve the sign-in on your phone. This page will connect your account automatically.", "SCAN QR");
          showMessage(`Device identified as ${product}. Finish the QR sign-in below to continue.`, "success");
        } else {
          setAuthState("Not signed in");
          controlHint.textContent = "Sign in with your Xiaomi account before connecting a device, or continue after Fastboot is connected.";
          setFlow("01", "Sign in to your Mi account", "Enter your Xiaomi ID, then password. Any verification step Xiaomi requires will appear here.", "READY");
          showMessage(`Device identified as ${product}. The page has only read Fastboot properties so far.`, "success");
        }
      } catch (error) {
        await closeDevice();
        connectButton.hidden = false;
        disconnectButton.hidden = true;
        deviceCode.textContent = "\u2014 \u2014 \u2014";
        setBootloaderState("Not checked");
        setUsbState("Not available");
        fastbootItem.dataset.state = "idle";
        setStatus("error", "Fastboot connection interrupted");
        controlHint.textContent = "Reconnect in Fastboot mode. Close other USB tabs or apps using this phone.";
        throw error;
      } finally {
        setBusy(false);
        refreshButton.disabled = !state.device;
        if (state.device) setStatus("connected", "Fastboot device connected");
      }
    }
    async function connectDevice() {
      if (!browserCanUseUsb() || state.busy) return;
      rebootFeedback.hidden = true;
      hideMessage();
      setBusy(true);
      connectButton.disabled = true;
      setStatus("busy", "Choose your Fastboot phone\u2026");
      let selectedDevice = false;
      try {
        const device = await navigator.usb.requestDevice({
          filters: [{ classCode: 255, subclassCode: 66, protocolCode: 3 }]
        });
        selectedDevice = true;
        state.unlockAccepted = false;
        state.finalUnlockAttempted = false;
        state.finalUnlockResponseReceived = false;
        state.device = device;
        await openFastboot2(device);
        setBusy(false);
        await inspectDevice();
      } catch (error) {
        if (error?.name === "NotFoundError" && !selectedDevice) {
          setStatus("idle", "No device selected");
          controlHint.textContent = "No Fastboot phone selected. If Android is running, use Reboot to Fastboot (ADB) first, then select the phone after FASTBOOT appears.";
          return;
        }
        await closeDevice();
        setStatus("error", "Could not read this device");
        setUsbState("Not available");
        controlHint.textContent = "Check the OTG cable, USB permission, and Fastboot mode.";
        showMessage(usbErrorMessage(error), "error");
      } finally {
        setBusy(false);
        connectButton.disabled = false;
      }
    }
    function usbErrorMessage(error) {
      const detail = error?.message || "USB connection failed.";
      if (error?.name === "NetworkError" || /transferIn|transferOut|transfer error|claimInterface/i.test(detail)) {
        return `${detail} Reconnect the USB data cable and close other USB tabs, ADB tools or phone-management apps. For an Android phone use Reboot to Fastboot (ADB); use Connect Fastboot only after FASTBOOT appears. On Windows, also check the USB driver if the connection still fails.`;
      }
      return detail;
    }
    function setAuthFeedback(text, tone = "info") {
      authFeedback.textContent = text;
      authFeedback.dataset.tone = tone;
      authFeedback.hidden = false;
    }
    function clearAuthFeedback() {
      authFeedback.hidden = true;
      authFeedback.textContent = "";
    }
    function restoreAuthStatus() {
      if (state.authSession) {
        setStatus("connected", "Xiaomi account connected");
      } else if (state.authMethod === "qr" && state.qrSession) {
        setStatus("idle", "Waiting for Xiaomi QR approval");
      } else if (state.loginSession) {
        setStatus("idle", "Xiaomi verification required");
      } else if (state.device) {
        setStatus("connected", "Fastboot device connected");
      } else {
        const usbReady = browserCanUseUsb();
        setStatus(usbReady ? "idle" : "error", usbReady ? "Waiting for a device" : "WebUSB is unavailable here");
      }
    }
    function isDeviceReadyForEligibility() {
      return Boolean(state.device && state.product && !/^(yes|true|1)$/i.test(String(state.unlocked || "")));
    }
    function showPasswordStep() {
      const user = accountIdInput.value.trim();
      if (!user) {
        setAuthFeedback("Enter your Xiaomi account ID, email, or phone number.", "error");
        accountIdInput.focus();
        return;
      }
      state.accountUser = user;
      accountIdPreview.textContent = user;
      accountStepUser.hidden = true;
      accountStepPassword.hidden = false;
      clearAuthFeedback();
      accountPasswordInput.focus();
    }
    function resetAuthPanels() {
      stopQrAuth();
      state.authMethod = "password";
      authLoginTabs.hidden = false;
      passwordLoginTab.setAttribute("aria-selected", "true");
      passwordLoginTab.tabIndex = 0;
      qrLoginTab.setAttribute("aria-selected", "false");
      qrLoginTab.tabIndex = -1;
      qrAuthPanel.hidden = true;
      authIntro.textContent = "Your password is hashed in this browser before it is sent through the Xiaomi sign-in service.";
      accountLoginForm.hidden = false;
      accountStepUser.hidden = false;
      accountStepPassword.hidden = true;
      accountVerification.hidden = true;
      verificationMethods.hidden = false;
      authCodeEntry.hidden = true;
      captchaPanel.hidden = true;
      captchaImage.removeAttribute("src");
      verificationCodeInput.value = "";
      captchaCodeInput.value = "";
    }
    function clearMiSession() {
      state.authSession = null;
      state.loginSession = null;
      state.accountUser = "";
      state.unlockSession = null;
      state.encryptData = null;
      accountIdInput.value = "";
      accountPasswordInput.value = "";
      accountIdPreview.textContent = "";
      resetAuthPanels();
      clearAuthFeedback();
      accountAuthPanel.hidden = true;
      setAuthState("Not signed in");
      loginButton.disabled = Boolean(state.device && /^(yes|true|1)$/i.test(String(state.unlocked || "")));
      loginButton.textContent = "Sign in with Xiaomi \u2197\uFE0E";
      prepareButton.disabled = true;
      eligibilityPanel.hidden = true;
      unlockReadyPanel.hidden = true;
      if (state.device) {
        flowPanel.hidden = /^(yes|true|1)$/i.test(String(state.unlocked || ""));
        setFlow("01", "Sign in to your Mi account", "Enter your Xiaomi ID, then password. Xiaomi may ask for an SMS or email verification code.", "READY");
        setStatus("connected", "Fastboot device connected");
      } else {
        flowPanel.hidden = true;
        setStatus(browserCanUseUsb() ? "idle" : "error", browserCanUseUsb() ? "Waiting for a device" : "WebUSB is unavailable here");
      }
    }
    async function handleTerminalAuthResult(result) {
      if (result.status === "authenticated") {
        stopQrAuth();
        authLoginTabs.hidden = true;
        qrAuthPanel.hidden = true;
        authIntro.textContent = "Your Xiaomi account is connected in this browser session.";
        state.authSession = result.session;
        state.loginSession = null;
        setAuthState("Signed in");
        loginButton.disabled = true;
        loginButton.textContent = "Mi account connected";
        accountLoginForm.hidden = true;
        accountVerification.hidden = true;
        captchaPanel.hidden = true;
        accountResetButton.textContent = "Clear Mi session";
        const deviceReady = isDeviceReadyForEligibility();
        prepareButton.disabled = !deviceReady;
        setFlow("02", "Mi account connected", deviceReady ? "Xiaomi sign-in succeeded. Next, ask Xiaomi whether this account can unlock the connected device." : "Xiaomi sign-in succeeded. Connect a Fastboot phone in this tab before checking unlock eligibility.", deviceReady ? "SIGNED IN" : "DEVICE NEEDED");
        setStatus("connected", "Xiaomi account connected");
        setAuthFeedback(deviceReady ? "Xiaomi sign-in completed. No unlock request has been sent." : "Xiaomi sign-in completed. No Fastboot phone is connected, so no eligibility or unlock request has been sent.", "success");
        setAuthState("Signed in");
        return;
      }
      state.loginSession = result.session;
      accountLoginForm.hidden = true;
      accountResetButton.textContent = "Cancel sign-in";
      accountVerification.hidden = result.status !== "verification_required" && result.status !== "code_sent";
      captchaPanel.hidden = result.status !== "captcha_required";
      if (result.status === "verification_required") {
        const options = result.options || [];
        phoneMethodOption.hidden = !options.includes(4);
        emailMethodOption.hidden = !options.includes(8);
        verificationMethods.hidden = !(options.includes(4) && options.includes(8));
        const preferred = options.includes(4) ? "PH" : "EM";
        const radio = accountAuthPanel.querySelector(`input[name="verification-method"][value="${preferred}"]`);
        if (radio) radio.checked = true;
        verificationCopy.textContent = options.includes(4) && options.includes(8) ? "Xiaomi requires a second step. Choose phone or email, then request a code." : `Xiaomi requires a second step. Request the code by ${preferred === "PH" ? "SMS" : "email"}.`;
        sendCodeButton.hidden = false;
        authCodeEntry.hidden = true;
        setFlow("01", "Xiaomi verification required", "Choose an available delivery method and enter the code Xiaomi sends.", "OTP REQUIRED");
        setAuthFeedback("Xiaomi accepted the account details and requires a verification code.");
        return;
      }
      if (result.status === "code_sent") {
        accountVerification.hidden = false;
        verificationMethods.hidden = true;
        sendCodeButton.hidden = true;
        authCodeEntry.hidden = false;
        verificationCopy.textContent = result.notice || "Xiaomi sent a verification code. Enter it below.";
        setFlow("01", "Enter Xiaomi verification code", "The code is sent to your Xiaomi account\u2019s registered contact method.", "CODE SENT");
        setAuthFeedback(result.notice || "Xiaomi sent a verification code.", "success");
        verificationCodeInput.focus();
        return;
      }
      if (result.status === "captcha_required") {
        const isSendCodeChallenge = result.session?.captchaChallenge?.stage === "send-code";
        accountVerification.hidden = !isSendCodeChallenge;
        verificationMethods.hidden = true;
        sendCodeButton.hidden = true;
        captchaPanel.hidden = false;
        captchaImage.src = result.captcha;
        setFlow("01", "Xiaomi CAPTCHA check", "Enter the CAPTCHA shown by Xiaomi to continue the sign-in step.", "CAPTCHA");
        setAuthFeedback("Xiaomi requested a CAPTCHA before continuing.");
        captchaCodeInput.focus();
        return;
      }
      if (result.status === "account_action_required") {
        accountVerification.hidden = true;
        captchaPanel.hidden = true;
        setFlow("01", "Xiaomi account action needed", "Xiaomi requires an account-security step before sign-in can finish.", "ACTION NEEDED");
        authFeedback.replaceChildren(document.createTextNode("Complete the required step on Xiaomi\u2019s official account site: "));
        const link = document.createElement("a");
        link.href = result.actionUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "Open Xiaomi account action";
        authFeedback.append(link);
        authFeedback.dataset.tone = "error";
        authFeedback.hidden = false;
        return;
      }
      throw new Error("Xiaomi returned an unsupported sign-in response.");
    }
    function stopQrAuth() {
      qrGeneration += 1;
      clearTimeout(qrPollTimer);
      clearInterval(qrExpiryTimer);
      qrPollTimer = null;
      qrExpiryTimer = null;
      qrController?.abort();
      qrController = null;
      state.qrSession = null;
      state.qrExpiresAt = 0;
      qrLoginImage.hidden = true;
      qrLoginImage.removeAttribute("src");
      qrLoginExpiry.textContent = "";
      qrCodeFrame.setAttribute("aria-busy", "false");
      qrRefreshButton.disabled = false;
    }
    function finishQrAuth(notice, kind = "expired") {
      stopQrAuth();
      qrCodeFrame.dataset.state = kind;
      qrCodePlaceholder.hidden = false;
      qrCodePlaceholder.textContent = kind === "expired" ? "Get a new QR code to continue" : "QR sign-in is unavailable";
      qrLoginStatus.textContent = notice;
      setAuthState("Not signed in");
      setFlow("01", kind === "expired" ? "Get a fresh Xiaomi QR code" : "QR sign-in could not finish", notice, kind === "expired" ? "QR EXPIRED" : "TRY AGAIN");
      restoreAuthStatus();
    }
    function updateQrExpiry() {
      const seconds = Math.max(0, Math.ceil((state.qrExpiresAt - Date.now()) / 1e3));
      if (!seconds) {
        finishQrAuth("This QR code expired. Generate a new code and scan again.");
        return false;
      }
      qrLoginExpiry.textContent = `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
      return true;
    }
    function scheduleQrPoll(generation, delay = 1e3) {
      if (generation !== qrGeneration || !state.qrSession) return;
      qrPollTimer = setTimeout(() => pollQrAuth(generation), Math.min(5e3, Math.max(1e3, Number(delay) || 1e3)));
    }
    async function pollQrAuth(generation) {
      if (generation !== qrGeneration || state.authMethod !== "qr" || !state.qrSession || !updateQrExpiry()) return;
      if (document.hidden) {
        scheduleQrPoll(generation, 2500);
        return;
      }
      try {
        const result = await postApi("/api/auth/qr/poll", { session: state.qrSession }, { signal: qrController.signal });
        if (generation !== qrGeneration) return;
        qrFailures = 0;
        if (result.status === "authenticated") {
          await handleTerminalAuthResult(result);
          return;
        }
        if (result.status === "phone_action_required") {
          stopQrAuth();
          state.loginSession = null;
          qrCodeFrame.dataset.state = "expired";
          qrCodePlaceholder.hidden = false;
          qrCodePlaceholder.textContent = "Complete any Xiaomi prompt on the scanning phone, then get a fresh QR code.";
          qrLoginStatus.textContent = "Finish verification on the scanning phone";
          setAuthState("Verification needed");
          setFlow("01", "Complete Xiaomi\u2019s check on your phone", "If the scanning phone shows an add-number or SMS check, finish it there. This sign-in is not complete; get a new QR code after completing the check.", "PHONE CHECK");
          setAuthFeedback(result.notice || "Complete the account check on the phone you scanned with, then scan a fresh code.");
          return;
        }
        if (result.status === "expired") {
          finishQrAuth("This QR code expired or was cancelled. Get a new code to sign in.");
          return;
        }
        if (!["waiting", "scanned"].includes(result.status) || !result.session) throw new Error("Xiaomi returned an unsupported QR response. Get a new code.");
        state.qrSession = result.session;
        qrLoginStatus.textContent = result.status === "scanned" ? "Scanned \u2014 approve sign-in on your phone" : "Waiting for you to scan and approve";
        scheduleQrPoll(generation, result.pollAfterMs);
      } catch (error) {
        if (generation !== qrGeneration || error.name === "AbortError") return;
        qrFailures += 1;
        if (qrFailures < 3 && Date.now() < state.qrExpiresAt) {
          qrLoginStatus.textContent = "Connection interrupted. Retrying\u2026";
          scheduleQrPoll(generation, 2500);
          return;
        }
        finishQrAuth("Could not check this QR code. Get a new code and try again.", "error");
        setAuthFeedback(error.message || "Xiaomi QR sign-in could not finish.", "error");
      }
    }
    async function startQrAuth() {
      if (state.busy || state.authSession || state.authMethod !== "qr") return;
      stopQrAuth();
      const generation = qrGeneration;
      qrController = new AbortController();
      qrFailures = 0;
      qrRefreshButton.disabled = true;
      qrCodeFrame.dataset.state = "loading";
      qrCodeFrame.setAttribute("aria-busy", "true");
      qrCodePlaceholder.hidden = false;
      qrCodePlaceholder.textContent = "Preparing your QR code\u2026";
      qrLoginStatus.textContent = "Requesting a code from Xiaomi\u2026";
      setAuthState("Preparing QR code\u2026");
      setFlow("01", "Sign in with a Xiaomi QR code", "Scan the code and approve this sign-in on your Xiaomi phone.", "PREPARING QR");
      clearAuthFeedback();
      try {
        const result = await postApi("/api/auth/qr/start", {}, { signal: qrController.signal });
        if (generation !== qrGeneration) return;
        const remainingMs = Number.isFinite(result.expiresInMs) ? result.expiresInMs : result.expiresAt - Date.now();
        if (!result.session || !/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(result.qrImage || "") || !Number.isFinite(remainingMs) || remainingMs <= 0) {
          throw new Error("Xiaomi did not return a usable QR code. Try getting a new code.");
        }
        state.qrSession = result.session;
        state.qrExpiresAt = Date.now() + Math.min(remainingMs, 5 * 60 * 1e3);
        qrLoginImage.src = result.qrImage;
        qrLoginImage.hidden = false;
        qrCodePlaceholder.hidden = true;
        qrCodeFrame.dataset.state = "waiting";
        qrCodeFrame.setAttribute("aria-busy", "false");
        qrRefreshButton.disabled = false;
        qrLoginStatus.textContent = "Waiting for you to scan and approve";
        setAuthState("Waiting for QR approval");
        setFlow("01", "Scan to connect your Mi account", "Approve the sign-in on your phone. This page will connect your account automatically.", "SCAN QR");
        if (!updateQrExpiry()) return;
        qrExpiryTimer = setInterval(updateQrExpiry, 1e3);
        scheduleQrPoll(generation, result.pollAfterMs);
      } catch (error) {
        if (generation !== qrGeneration || error.name === "AbortError") return;
        finishQrAuth("Could not get a QR code from Xiaomi.", "error");
        setAuthFeedback(error.message || "Try again or use password sign-in.", "error");
      }
    }
    function selectLoginMethod(method) {
      if (state.busy || state.authSession || state.authMethod === method) return;
      resetAuthPanels();
      state.authMethod = method;
      state.loginSession = null;
      state.accountUser = "";
      accountPasswordInput.value = "";
      accountIdPreview.textContent = "";
      clearAuthFeedback();
      const qr = method === "qr";
      passwordLoginTab.setAttribute("aria-selected", String(!qr));
      passwordLoginTab.tabIndex = qr ? -1 : 0;
      qrLoginTab.setAttribute("aria-selected", String(qr));
      qrLoginTab.tabIndex = qr ? 0 : -1;
      accountLoginForm.hidden = qr;
      qrAuthPanel.hidden = !qr;
      authIntro.textContent = qr ? "Scan Xiaomi\u2019s sign-in code and confirm on your phone. You do not need to enter a password on this page." : "Your password is hashed in this browser before it is sent through the Xiaomi sign-in service.";
      if (qr) {
        startQrAuth();
      } else {
        setAuthState("Ready to sign in");
        setFlow("01", "Sign in to your Mi account", "Enter your Xiaomi ID and password, or choose QR code to scan and approve.", "READY");
        restoreAuthStatus();
        accountIdInput.focus();
      }
    }
    async function startTerminalAuth(event) {
      event.preventDefault();
      if (state.busy) return;
      if (accountStepUser.hidden === false) {
        showPasswordStep();
        return;
      }
      const user = accountIdInput.value.trim();
      const password = accountPasswordInput.value;
      if (!user || !password) {
        setAuthFeedback("Enter your Xiaomi ID and password to continue.", "error");
        return;
      }
      const passwordHash = md5Hex(password).toUpperCase();
      accountPasswordInput.value = "";
      state.accountUser = user;
      setBusy(true);
      loginButton.disabled = true;
      accountResetButton.disabled = true;
      el("#account-submit-button").disabled = true;
      setAuthState("Signing in\u2026");
      setStatus("busy", "Signing in to Xiaomi\u2026");
      clearAuthFeedback();
      setFlow("01", "Signing in to your Mi account", "Xiaomi checks the account details; this page will show any OTP or CAPTCHA step here.", "CONNECTING");
      try {
        const result = await postApi("/api/auth/terminal/start", { user, passwordHash });
        await handleTerminalAuthResult(result);
      } catch (error) {
        state.loginSession = null;
        setAuthState("Not signed in");
        setFlow("01", "Xiaomi sign-in could not finish", "Check the account details or complete any account-security requirement, then try again.", "SIGN-IN FAILED");
        setAuthFeedback(error.message || "Xiaomi sign-in failed.", "error");
        if (!accountAuthPanel.hidden) {
          accountLoginForm.hidden = false;
          accountStepUser.hidden = false;
          accountStepPassword.hidden = true;
          accountResetButton.textContent = "Cancel sign-in";
        }
        setStatus(state.device ? "connected" : "error", state.device ? "Fastboot device connected" : "Sign-in failed");
      } finally {
        setBusy(false);
        accountResetButton.disabled = false;
        el("#account-submit-button").disabled = false;
        loginButton.disabled = Boolean(state.authSession) || Boolean(state.device && /^(yes|true|1)$/i.test(String(state.unlocked || ""))) || !accountAuthPanel.hidden;
        restoreAuthStatus();
      }
    }
    async function sendTerminalAuthCode() {
      if (!state.loginSession || state.busy) return;
      const selected = accountAuthPanel.querySelector('input[name="verification-method"]:checked');
      const method = selected?.value || (state.loginSession.verificationOptions?.includes(4) ? "PH" : "EM");
      setBusy(true);
      sendCodeButton.disabled = true;
      accountResetButton.disabled = true;
      clearAuthFeedback();
      setStatus("busy", "Requesting Xiaomi code\u2026");
      try {
        const result = await postApi("/api/auth/terminal/send-code", { session: state.loginSession, method });
        await handleTerminalAuthResult(result);
      } catch (error) {
        setAuthFeedback(error.message || "Xiaomi could not send a verification code.", "error");
      } finally {
        setBusy(false);
        sendCodeButton.disabled = false;
        accountResetButton.disabled = false;
        restoreAuthStatus();
      }
    }
    async function verifyTerminalAuthCode() {
      if (!state.loginSession || state.busy) return;
      const ticket = verificationCodeInput.value.trim();
      if (!ticket) {
        setAuthFeedback("Enter the verification code Xiaomi sent.", "error");
        verificationCodeInput.focus();
        return;
      }
      setBusy(true);
      el("#verify-code-button").disabled = true;
      accountResetButton.disabled = true;
      setStatus("busy", "Verifying Xiaomi code\u2026");
      clearAuthFeedback();
      try {
        const result = await postApi("/api/auth/terminal/verify-code", { session: state.loginSession, ticket });
        verificationCodeInput.value = "";
        await handleTerminalAuthResult(result);
      } catch (error) {
        verificationCodeInput.value = "";
        setAuthFeedback(error.message || "Xiaomi could not verify that code.", "error");
        verificationCodeInput.focus();
      } finally {
        setBusy(false);
        el("#verify-code-button").disabled = false;
        accountResetButton.disabled = false;
        restoreAuthStatus();
      }
    }
    async function submitTerminalCaptcha() {
      if (!state.loginSession || state.busy) return;
      const code = captchaCodeInput.value.trim();
      if (!code) {
        setAuthFeedback("Enter the characters shown in the CAPTCHA.", "error");
        captchaCodeInput.focus();
        return;
      }
      setBusy(true);
      el("#captcha-submit-button").disabled = true;
      accountResetButton.disabled = true;
      setStatus("busy", "Checking Xiaomi CAPTCHA\u2026");
      clearAuthFeedback();
      try {
        const result = await postApi("/api/auth/terminal/captcha", { session: state.loginSession, code });
        captchaCodeInput.value = "";
        await handleTerminalAuthResult(result);
      } catch (error) {
        captchaCodeInput.value = "";
        setAuthFeedback(error.message || "Xiaomi could not verify that CAPTCHA.", "error");
        captchaCodeInput.focus();
      } finally {
        setBusy(false);
        el("#captcha-submit-button").disabled = false;
        accountResetButton.disabled = false;
        restoreAuthStatus();
      }
    }
    function signInWithXiaomi() {
      if (state.busy || state.authSession || state.device && /^(yes|true|1)$/i.test(String(state.unlocked || ""))) return;
      flowPanel.hidden = false;
      accountAuthPanel.hidden = false;
      resetAuthPanels();
      accountLoginForm.hidden = false;
      accountVerification.hidden = true;
      captchaPanel.hidden = true;
      accountStepUser.hidden = false;
      accountStepPassword.hidden = true;
      accountResetButton.textContent = "Cancel sign-in";
      setAuthState("Ready to sign in");
      loginButton.disabled = true;
      prepareButton.disabled = true;
      setStatus("idle", "Xiaomi sign-in ready");
      clearAuthFeedback();
      selectLoginMethod("qr");
    }
    async function checkEligibility() {
      if (!state.device || !state.product || !state.authSession || state.busy) return;
      setBusy(true);
      prepareButton.disabled = true;
      setStatus("busy", "Checking with Xiaomi\u2026");
      setFlow("02", "Checking unlock eligibility", "Xiaomi is checking this account and device model.", "CHECKING");
      hideMessage();
      try {
        const result = await postApi("/api/unlock/prepare", { session: state.authSession, product: state.product });
        state.unlockSession = result.session;
        serverNotice.textContent = result.notice || "Xiaomi accepted the eligibility check.";
        if (result.cleanOrNot === 1) {
          const wipeNotice = document.createElement("span");
          wipeNotice.className = "notice-wipe";
          wipeNotice.textContent = " Xiaomi indicates user data will be erased.";
          serverNotice.append(wipeNotice);
        }
        eligibilityPanel.hidden = false;
        backupConfirm.checked = false;
        requestTokenButton.disabled = true;
        setFlow("03", "Xiaomi approved the eligibility check", "Back up your data, then confirm before asking Xiaomi for the unlock authorization.", "ELIGIBLE");
        setStatus("connected", "Eligibility response received");
        showMessage("Eligibility check completed. The phone has not been unlocked or modified.", "success");
      } catch (error) {
        setFlow("02", "Unlock eligibility unavailable", "Xiaomi did not approve or could not complete this account and device check.", "CHECK FAILED");
        setStatus("error", "Xiaomi eligibility check failed");
        showMessage(error.message || "Xiaomi eligibility check failed.", "error");
      } finally {
        setBusy(false);
        prepareButton.disabled = !state.authSession;
      }
    }
    async function requestToken() {
      if (!state.device || !state.unlockSession || !backupConfirm.checked || state.busy) return;
      setBusy(true);
      requestTokenButton.disabled = true;
      setStatus("busy", "Requesting Xiaomi authorization\u2026");
      setFlow("03", "Requesting unlock authorization", "Sending the connected device token to Xiaomi for an account and model check.", "REQUESTING");
      hideMessage();
      try {
        const deviceToken = await getDeviceToken(usbLink());
        const result = await postApi("/api/unlock/token", {
          session: state.unlockSession,
          deviceToken,
          confirmed: true
        });
        state.encryptData = result.encryptData;
        state.unlockSession = null;
        prepareButton.disabled = true;
        setAuthState("Authorization ready");
        eligibilityPanel.hidden = true;
        unlockReadyPanel.hidden = false;
        unlockConfirm.checked = false;
        unlockButton.disabled = true;
        setFlow("04", "Authorization is ready", "Review the final action. The bootloader command is sent only after your confirmation.", "READY TO UNLOCK");
        setStatus("connected", "Xiaomi authorization received");
        showMessage("Xiaomi returned authorization for this device. No unlock command has been sent yet.", "success");
      } catch (error) {
        if (error?.name === "TimeoutError") {
          await closeStalledUsb();
          setFlow("03", "The phone stopped responding", "Reconnect it in Fastboot mode, then check eligibility again. Your Mi account is still signed in.", "RECONNECT");
          setStatus("error", "USB connection stalled");
          showMessage(`${error.message} No bootloader command has been sent.`, "error");
          return;
        }
        setFlow("03", "Xiaomi did not issue authorization", "The account, region, model, or current Xiaomi policy may prevent this unlock.", "NOT APPROVED");
        setStatus("error", "Unlock authorization failed");
        setAuthFeedback(`${error.message || "Xiaomi did not issue authorization."} No bootloader command has been sent.`, "error");
        showMessage(error.message || "Xiaomi did not issue unlock authorization.", "error");
      } finally {
        setBusy(false);
        requestTokenButton.disabled = !backupConfirm.checked || !state.unlockSession;
      }
    }
    async function stageAndUnlock() {
      if (!state.device || !state.encryptData || !unlockConfirm.checked || state.busy) return;
      setBusy(true);
      unlockButton.disabled = true;
      setStatus("busy", "Staging Xiaomi authorization\u2026");
      setFlow("04", "Unlock command in progress", "Keep the cable connected. Check the target phone for any on-device confirmation.", "IN PROGRESS");
      hideMessage();
      clearAuthFeedback();
      let finalCommandAttempted = false;
      let finalResponseReceived = false;
      state.unlockAccepted = false;
      state.finalUnlockAttempted = false;
      state.finalUnlockResponseReceived = false;
      try {
        const payload = hexToBytes(state.encryptData);
        await stageAuthorization(usbLink(), payload, {
          onSending: () => setStatus("busy", "Sending Xiaomi authorization to the phone\u2026")
        });
        finalCommandAttempted = true;
        state.finalUnlockAttempted = true;
        const result = await sendOemUnlock(usbLink());
        finalResponseReceived = true;
        state.finalUnlockResponseReceived = true;
        state.encryptData = null;
        if (result.code !== "OKAY") throw new Error(result.value || "The bootloader rejected the unlock command.");
        state.unlockAccepted = true;
        state.authSession = null;
        setAuthState("Session cleared");
        setStatus("connected", "Unlock command accepted");
        setFlow("04", "Unlock command accepted", "The target may now erase data or reboot. Follow any confirmation shown on the phone.", "COMMAND ACCEPTED", "accepted");
        showMessage("Fastboot accepted Xiaomi\u2019s unlock authorization. Follow any on-device prompt and allow the phone to reboot.", "success");
      } catch (error) {
        state.encryptData = null;
        const outcomeUnclear = finalCommandAttempted && !finalResponseReceived;
        if (error?.name === "TimeoutError") {
          await closeStalledUsb();
          if (outcomeUnclear) setBootloaderState("Result unknown");
        }
        const canRetry = !finalCommandAttempted && Boolean(state.authSession);
        if (canRetry) {
          unlockReadyPanel.hidden = true;
          setAuthState("Signed in");
          prepareButton.disabled = !isDeviceReadyForEligibility();
        }
        setStatus("error", outcomeUnclear ? "Unlock result unknown" : "Unlock did not complete");
        setFlow(
          "04",
          outcomeUnclear ? "Unlock result unknown" : "Unlock did not complete",
          outcomeUnclear ? "Fastboot did not return a final result. Check the phone's bootloader status before trying again." : canRetry ? state.device ? "Nothing on the phone changed. Check eligibility again to get a fresh Xiaomi authorization; you are still signed in." : "Nothing on the phone changed. Reconnect it in Fastboot mode, then check eligibility again; you are still signed in." : "Reconnect and repeat the Xiaomi authorization check if needed.",
          canRetry ? "RETRY" : "STOPPED",
          canRetry ? null : outcomeUnclear ? "unknown" : "stopped"
        );
        const guidance = outcomeUnclear ? " The final command may have reached the phone; keep it connected and check its bootloader status before retrying." : finalCommandAttempted ? " The phone returned a rejection; no successful unlock was reported." : " The final unlock command was not attempted.";
        showMessage(`${error.message || "The bootloader did not accept the unlock command."}${guidance}`, "error");
      } finally {
        setBusy(false);
        unlockButton.disabled = true;
      }
    }
    async function closeDevice() {
      const device = state.device;
      if (device?.opened) {
        try {
          if (state.iface !== null) await device.releaseInterface(state.iface);
        } catch (_) {
        }
        try {
          await device.close();
        } catch (_) {
        }
      }
      state.device = null;
      state.iface = null;
      state.inEndpoint = null;
      state.outEndpoint = null;
    }
    async function rebootToBootloader() {
      if (!browserCanUseUsb() || state.busy || state.device) return;
      const controller3 = new AbortController();
      adbRebootController = controller3;
      setBusy(true);
      showRebootFeedback("Choose the phone that is running Android. USB debugging must be enabled on that phone.");
      let selectedDevice = false;
      try {
        const selected = navigator.usb.requestDevice({ filters: [{ classCode: 255, subclassCode: 66, protocolCode: 1 }] });
        const device = await selected;
        selectedDevice = true;
        controller3.signal.throwIfAborted();
        if (state.authMethod === "qr" && !state.authSession && !accountAuthPanel.hidden) {
          finishQrAuth("The phone is changing modes. Get a fresh QR code after it reconnects.");
        }
        const { rebootAdbToBootloader } = await import("./adb-reboot.bundle.js");
        controller3.signal.throwIfAborted();
        const result = await rebootAdbToBootloader(device, {
          signal: controller3.signal,
          onStatus(phase) {
            if (controller3.signal.aborted) return;
            const copy = {
              connecting: "Connecting to Android over USB\u2026",
              authorizing: "Unlock the target phone and tap Allow on its USB debugging prompt. Keep this tab open.",
              rebooting: "Sending the reboot-to-bootloader command. The phone will disconnect as it changes modes\u2026"
            };
            showRebootFeedback(copy[phase] || "Connecting to the phone\u2026");
          }
        });
        if (result.acknowledged) {
          showRebootFeedback("Android accepted the reboot-to-bootloader request. When FASTBOOT appears on the phone, tap Connect device and select it again.", "success");
        } else {
          showRebootFeedback("The USB connection ended before Android acknowledged the reboot. Check the phone: if FASTBOOT appears, tap Connect device; otherwise unlock the phone and try again.");
        }
      } catch (error) {
        if (error?.name === "NotFoundError" && !selectedDevice) showRebootFeedback("No Android phone selected. Enable USB debugging and try again.");
        else if (controller3.signal.aborted || error?.name === "AbortError") showRebootFeedback("ADB connection cancelled. Check the phone if a reboot request was already sent.");
        else showRebootFeedback(usbErrorMessage(error), "error");
      } finally {
        adbRebootController = null;
        setBusy(false);
      }
    }
    async function rebootToSystem() {
      if (!state.device || state.busy) return;
      const operation = { device: state.device, endpoint: state.inEndpoint, written: false, acknowledged: false, rejected: false, disconnected: false };
      state.reboot = operation;
      setBusy(true);
      if (state.authMethod === "qr" && !state.authSession && !accountAuthPanel.hidden) {
        finishQrAuth("Reboot requested. Get a fresh QR code after the phone reconnects.");
      } else stopQrAuth();
      state.encryptData = null;
      state.unlockSession = null;
      unlockButton.disabled = true;
      requestTokenButton.disabled = true;
      backupConfirm.checked = false;
      unlockConfirm.checked = false;
      showRebootFeedback("Sending Fastboot reboot to return the phone to Android\u2026");
      let timer;
      let notice;
      let tone = "info";
      try {
        await Promise.race([
          writeCommand(usbLink(), "reboot", "Reboot-to-system USB transfer", { timeoutMs: 0 }),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              operation.timedOut = true;
              reject(new Error("The reboot USB transfer timed out. Check the phone and reconnect it before retrying."));
            }, 8e3);
          })
        ]);
        clearTimeout(timer);
        operation.written = true;
        const response = await Promise.race([
          readResponse({ device: operation.device, inEndpoint: operation.endpoint }, { timeoutMs: 0 }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Fastboot did not return a reboot acknowledgement.")), 8e3);
          })
        ]);
        if (response.code !== "OKAY") {
          operation.rejected = true;
          throw new Error(response.value || "Fastboot rejected the reboot command.");
        }
        operation.acknowledged = true;
        notice = "Fastboot accepted Reboot to System. Let the phone start Android normally. Xiaomi\u2019s waiting period is unchanged.";
        tone = "success";
      } catch (error) {
        if (operation.written && !operation.rejected) {
          notice = "The reboot command was sent, but Fastboot did not return a final acknowledgement. The phone may already be restarting; check its screen before trying again.";
        } else {
          notice = error?.message || "The reboot command could not be sent. Check the cable and reconnect the phone.";
          tone = "error";
        }
      } finally {
        clearTimeout(timer);
        if (operation.acknowledged || operation.written && !operation.rejected || operation.disconnected || operation.timedOut) {
          await disconnectDevice({ preserveMessage: true });
          summaryLabel.textContent = operation.acknowledged ? "REBOOT ACCEPTED" : "CHECK PHONE";
          deviceName.textContent = operation.acknowledged ? "Phone restarting to Android" : "Check the phone\u2019s screen";
          deviceDetail.textContent = "Reconnect in Fastboot when you are ready to continue. Any Xiaomi waiting period still applies.";
          setStatus(operation.acknowledged ? "success" : "idle", operation.acknowledged ? "Reboot to System accepted" : "Reboot result unconfirmed");
          controlHint.textContent = "Return to Fastboot and reconnect whenever you want to check eligibility again.";
        }
        state.reboot = null;
        setBusy(false);
        showRebootFeedback(notice, tone);
      }
    }
    async function disconnectDevice({ preserveMessage = false } = {}) {
      stopQrAuth();
      state.authSession = null;
      state.loginSession = null;
      state.accountUser = "";
      state.unlockSession = null;
      state.encryptData = null;
      state.unlockAccepted = false;
      state.finalUnlockAttempted = false;
      state.finalUnlockResponseReceived = false;
      state.product = null;
      state.unlocked = null;
      await closeDevice();
      summaryLabel.textContent = "NO DEVICE SELECTED";
      deviceName.textContent = "Put your phone in Fastboot";
      deviceDetail.textContent = "Connect the target phone to this Android host using a USB OTG cable.";
      deviceCode.textContent = "\u2014 \u2014 \u2014";
      setBootloaderState("Not checked");
      setUsbState("Waiting");
      setAuthState("Not signed in");
      accountIdInput.value = "";
      accountPasswordInput.value = "";
      accountIdPreview.textContent = "";
      accountAuthPanel.hidden = true;
      resetAuthPanels();
      clearAuthFeedback();
      connectButton.hidden = false;
      connectButton.disabled = !browserCanUseUsb();
      refreshButton.disabled = true;
      loginButton.disabled = false;
      loginButton.textContent = "Sign in with Xiaomi \u2197\uFE0E";
      prepareButton.disabled = true;
      disconnectButton.hidden = true;
      flowPanel.hidden = true;
      eligibilityPanel.hidden = true;
      unlockReadyPanel.hidden = true;
      backupConfirm.checked = false;
      unlockConfirm.checked = false;
      fastbootItem.dataset.state = "idle";
      setStatus(browserCanUseUsb() ? "idle" : "error", browserCanUseUsb() ? "Waiting for a device" : "WebUSB is unavailable here");
      if (!preserveMessage) hideMessage();
      updateRebootControls();
      controlHint.textContent = browserCanUseUsb() ? "Preview Xiaomi sign-in now, or connect a Fastboot phone for eligibility checking." : "Xiaomi sign-in can be previewed here; WebUSB needs Chrome on Android over HTTPS.";
    }
    navigator.usb?.addEventListener("disconnect", (event) => {
      if (event.device !== state.device) return;
      if (state.reboot?.device === event.device) {
        state.reboot.disconnected = true;
        return;
      }
      stopQrAuth();
      const unlockAccepted = state.unlockAccepted;
      const finalResultUnknown = state.finalUnlockAttempted && !state.finalUnlockResponseReceived;
      const disconnectedDuringUnlock = unlockAccepted || finalResultUnknown;
      const previousProduct = state.product;
      state.authSession = null;
      state.loginSession = null;
      state.accountUser = "";
      state.unlockSession = null;
      state.encryptData = null;
      state.device = null;
      state.product = null;
      state.unlocked = null;
      state.unlockAccepted = false;
      state.finalUnlockAttempted = false;
      state.finalUnlockResponseReceived = false;
      state.iface = null;
      state.inEndpoint = null;
      state.outEndpoint = null;
      summaryLabel.textContent = unlockAccepted ? "UNLOCK COMMAND ACCEPTED" : finalResultUnknown ? "UNLOCK RESULT UNKNOWN" : "DEVICE DISCONNECTED";
      deviceName.textContent = unlockAccepted ? "Phone restarting after unlock" : finalResultUnknown ? "Check the phone before retrying" : "USB connection ended";
      deviceDetail.textContent = unlockAccepted ? "Fastboot accepted Xiaomi\u2019s authorization and the phone disconnected. Reconnect after it restarts to verify the bootloader status." : finalResultUnknown ? "USB disconnected during the final unlock command. The phone may have accepted it; check its bootloader status before trying again." : "Reconnect the OTG cable and start a new session.";
      deviceCode.textContent = disconnectedDuringUnlock && previousProduct ? previousProduct : "\u2014 \u2014 \u2014";
      setBootloaderState(unlockAccepted ? "Unlock accepted \xB7 verify" : finalResultUnknown ? "Result unknown" : "Not checked");
      setUsbState("Disconnected");
      setAuthState(disconnectedDuringUnlock ? "Session cleared" : "Not signed in");
      accountIdInput.value = "";
      accountPasswordInput.value = "";
      accountIdPreview.textContent = "";
      accountAuthPanel.hidden = true;
      resetAuthPanels();
      clearAuthFeedback();
      connectButton.hidden = false;
      refreshButton.disabled = true;
      loginButton.disabled = false;
      loginButton.textContent = "Sign in with Xiaomi \u2197\uFE0E";
      prepareButton.disabled = true;
      disconnectButton.hidden = true;
      flowPanel.hidden = !disconnectedDuringUnlock;
      eligibilityPanel.hidden = true;
      unlockReadyPanel.hidden = true;
      fastbootItem.dataset.state = "idle";
      if (unlockAccepted) {
        fastbootItem.dataset.state = "pass";
        controlHint.textContent = "Reconnect the phone after startup and check whether Fastboot reports the bootloader as unlocked.";
        setStatus("success", "Unlock accepted; phone disconnected");
        setFlow("04", "Unlock command accepted", "Let the phone restart, then reconnect it to verify the bootloader status.", "ACCEPTED", "accepted");
        showMessage("Fastboot accepted Xiaomi\u2019s unlock authorization before disconnecting. Reconnect after the phone restarts to confirm the unlocked status.", "success");
      } else if (finalResultUnknown) {
        controlHint.textContent = "Check the phone\u2019s bootloader status before attempting another unlock.";
        setStatus("error", "Unlock result unknown; check phone");
        setFlow("04", "Unlock result unknown", "Fastboot disconnected before returning the final result. Check the phone\u2019s bootloader status before trying again.", "CHECK DEVICE", "unknown");
        showMessage("The USB connection ended during the final unlock command. The phone may have accepted it; verify its bootloader status before retrying.", "error");
      } else {
        controlHint.textContent = "The USB connection ended. Reconnect the phone and start a new session.";
        setStatus("error", "Device disconnected");
        showMessage("The USB connection ended. Account session and unlock authorization were cleared from this page.", "error");
      }
      updateRebootControls();
    });
    connectButton.addEventListener("click", connectDevice);
    refreshButton.addEventListener("click", () => {
      if (state.device && !state.busy) return inspectDevice().catch((error) => showMessage(usbErrorMessage(error), "error"));
    });
    loginButton.addEventListener("click", signInWithXiaomi);
    passwordLoginTab.addEventListener("click", () => selectLoginMethod("password"));
    qrLoginTab.addEventListener("click", () => selectLoginMethod("qr"));
    qrRefreshButton.addEventListener("click", startQrAuth);
    authLoginTabs.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) || state.busy || state.authSession) return;
      event.preventDefault();
      const method = event.key === "Home" ? "qr" : event.key === "End" ? "password" : state.authMethod === "qr" ? "password" : "qr";
      selectLoginMethod(method);
      (method === "qr" ? qrLoginTab : passwordLoginTab).focus();
    });
    window.addEventListener("pagehide", () => {
      adbRebootController?.abort();
      if (state.authMethod === "qr" && !state.authSession && !accountAuthPanel.hidden) finishQrAuth("Get a new QR code to resume sign-in.");
      else stopQrAuth();
    });
    accountLoginForm.addEventListener("submit", startTerminalAuth);
    el("#account-next-button").addEventListener("click", showPasswordStep);
    el("#account-back-button").addEventListener("click", () => {
      accountPasswordInput.value = "";
      accountStepPassword.hidden = true;
      accountStepUser.hidden = false;
      accountIdInput.focus();
    });
    el("#account-cancel-button").addEventListener("click", clearMiSession);
    accountResetButton.addEventListener("click", clearMiSession);
    sendCodeButton.addEventListener("click", sendTerminalAuthCode);
    el("#resend-code-button").addEventListener("click", sendTerminalAuthCode);
    el("#verify-code-button").addEventListener("click", verifyTerminalAuthCode);
    el("#captcha-submit-button").addEventListener("click", submitTerminalCaptcha);
    prepareButton.addEventListener("click", checkEligibility);
    requestTokenButton.addEventListener("click", requestToken);
    unlockButton.addEventListener("click", stageAndUnlock);
    disconnectButton.addEventListener("click", () => {
      if (!state.busy) disconnectDevice();
    });
    rebootBootloaderButton.addEventListener("click", rebootToBootloader);
    rebootSystemButton.addEventListener("click", rebootToSystem);
    cancelRebootButton.addEventListener("click", () => adbRebootController?.abort());
    backupConfirm.addEventListener("change", () => {
      requestTokenButton.disabled = !backupConfirm.checked || state.busy;
    });
    unlockConfirm.addEventListener("change", () => {
      unlockButton.disabled = !unlockConfirm.checked || !state.encryptData || state.busy;
    });
    describeBrowserSupport();
    return controller2;
  }

  // src/client/guided-flow.js
  function guideStep({ connected, signedIn, eligible, authorized, terminal, preparation, verificationOnly }) {
    if (terminal || authorized) return 5;
    if (!signedIn && !verificationOnly) return 1;
    if (!connected) return preparation === "fastboot" ? 3 : 2;
    if (eligible) return 5;
    return 4;
  }
  function recoveryMessage(error, connected) {
    if (/(?:not associated|not bound|not linked|no linked|no associated|bind|add|associate|link).{0,45}phone number|phone number.{0,45}(?:not associated|not bound|not linked|required|missing)/i.test(error)) {
      return "Next: on your phone, open Settings \u2192 Xiaomi Account \u2192 Account security (or Sign-in & security). Add a phone number and verify it with the SMS code. Then clear the Mi session on this page, sign in again, and repeat the eligibility / authorization check. Adding a number does not bypass Xiaomi\u2019s eligibility rules or waiting period.";
    }
    return connected ? "Next: read Xiaomi\u2019s response above. For a waiting timer, wait the stated period. For a USB issue, use More options to disconnect, reconnect the cable, and check again." : "Next: check the data cable / OTG adapter and FASTBOOT screen, then reconnect. Close other apps or browser tabs using this phone.";
  }
  function initGuide(doc, controller2) {
    const q = (selector) => doc.querySelector(selector);
    const setup = q("#guided-setup");
    if (!setup) return;
    const main = q(".session-main");
    const extra = q("#guide-extra-actions");
    let preparation = null;
    let verifyingResult = false;
    const originalFlow = q("#unlock-flow");
    const originalMessage = q("#inline-message");
    const setText = (node, text) => {
      if (node.textContent !== text) node.textContent = text;
    };
    const setHidden = (node, value) => {
      if (node.hidden !== value) node.hidden = value;
    };
    for (const id of ["refresh-button", "reboot-system-button", "disconnect-button"]) extra.append(q(`#${id}`));
    setup.hidden = false;
    q("#guide-more").hidden = false;
    main.classList.add("guided-session");
    q(".device-tools").after(q("#guide-connect-next"));
    q("#guide-connect-next").classList.replace("button-orange", "button-outline");
    const reconnect = doc.createElement("button");
    reconnect.type = "button";
    reconnect.className = "button button-outline";
    reconnect.textContent = "Reconnect to verify bootloader status";
    extra.append(reconnect);
    reconnect.addEventListener("click", () => {
      verifyingResult = true;
      preparation = "fastboot";
      sync();
      q("#guide-title").focus();
    });
    function sync() {
      const { connected, signedIn, alreadyUnlocked, outcome } = controller2.snapshot();
      const terminal = !verifyingResult && (!originalFlow.hidden && Boolean(outcome) || alreadyUnlocked);
      const eligible = !q("#eligibility-panel").hidden;
      const authorized = !q("#unlock-ready-panel").hidden;
      const loginOpen = !q("#account-auth-panel").hidden && !signedIn && !authorized;
      const step = guideStep({ connected, signedIn, eligible, authorized, terminal, preparation, verificationOnly: verifyingResult });
      const mode = step === 2 && preparation === "android" ? "android" : { 1: "3", 2: "1", 3: "2", 4: "4", 5: "5" }[step];
      if (main.dataset.guide !== mode) main.dataset.guide = mode;
      main.classList.toggle("guide-login-open", loginOpen);
      main.classList.toggle("guide-device-connected", connected);
      const content = {
        1: ["Prepare your phone", "What does the phone you want to unlock show?"],
        android: ["Open the FASTBOOT screen", "Turn on USB debugging, plug in the cable, then tap Reboot to Fastboot and allow the prompt."],
        2: ["Connect your phone", "Plug in the phone showing FASTBOOT, then tap Connect Fastboot."],
        3: ["Sign in to Xiaomi", "Use the Mi account linked to the phone you want to unlock."],
        4: ["Check unlock eligibility", "Ask Xiaomi if this account can unlock this phone."],
        5: [alreadyUnlocked ? "Your bootloader is already unlocked" : terminal ? "Check your unlock result" : "Confirm before unlocking", alreadyUnlocked ? "This phone reports an unlocked bootloader. No further unlock command is needed." : terminal ? "See the result below. If the phone restarted, reconnect to check it." : "Back up first. Unlocking erases the phone."]
      }[mode];
      setText(q("#guide-step-label"), `STEP ${step} OF 5`);
      setText(q("#guide-title"), content[0]);
      setText(q("#guide-description"), content[1]);
      for (const item of doc.querySelectorAll("[data-guide-step]")) {
        const number = Number(item.dataset.guideStep);
        const status = number === step ? "current" : number < step ? "done" : "upcoming";
        if (item.dataset.state !== status) item.dataset.state = status;
        if (number === step) {
          if (item.getAttribute("aria-current") !== "step") item.setAttribute("aria-current", "step");
        } else item.removeAttribute("aria-current");
      }
      setHidden(q("#guide-choices"), mode !== "1");
      setHidden(q("#guide-connect-next"), mode !== "android");
      setHidden(q("#guide-back"), step === 1 || connected || terminal || mode === "1" && !preparation);
      q("#guide-back").disabled = q("#disconnect-button").disabled;
      q("#guide-connect-next").disabled = q("#reboot-bootloader-button").disabled;
      setHidden(reconnect, connected || !terminal);
      q("#login-button").classList.toggle("guide-primary", step === 1);
      q("#prepare-button").classList.toggle("guide-primary", step === 4);
      const recovery2 = q("#guide-recovery");
      const error = !originalMessage.hidden && originalMessage.dataset.tone === "error";
      setHidden(recovery2, !error);
      if (error) setText(recovery2, recoveryMessage(originalMessage.textContent, connected));
    }
    const recovery = doc.createElement("p");
    recovery.id = "guide-recovery";
    recovery.className = "guide-recovery";
    recovery.hidden = true;
    originalMessage.after(recovery);
    q("#guide-phone-on").addEventListener("click", () => {
      preparation = "android";
      sync();
      q("#guide-title").focus();
    });
    q("#guide-fastboot").addEventListener("click", () => {
      preparation = "fastboot";
      sync();
      q("#guide-title").focus();
    });
    q("#guide-connect-next").addEventListener("click", () => {
      preparation = "fastboot";
      sync();
      q("#guide-title").focus();
    });
    q("#guide-back").addEventListener("click", () => {
      if (!q("#account-auth-panel").hidden) q("#account-reset-button").click();
      preparation = null;
      sync();
      q("#guide-title").focus();
    });
    controller2.subscribe(sync);
    const observer = new MutationObserver(sync);
    for (const node of [originalMessage]) observer.observe(node, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["hidden", "data-tone"] });
    for (const node of [originalFlow, q("#account-auth-panel"), q("#eligibility-panel"), q("#unlock-ready-panel"), q("#disconnect-button"), q("#reboot-bootloader-button")]) observer.observe(node, { attributes: true, attributeFilter: ["hidden", "disabled"] });
    sync();
  }

  // src/client/account-dialog.js
  function initAccountDialog(doc) {
    const dialog = doc.querySelector("#buy-dialog");
    const open = doc.querySelector("#buy-open");
    if (!dialog || !open) return;
    open.addEventListener("click", () => {
      if (dialog.showModal) dialog.showModal();
      else dialog.setAttribute("open", "");
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog || event.target.closest("[data-close]")) dialog.close();
    });
  }

  // src/client/visual.js
  var BUSY_TAGS = /CHECKING|REQUESTING|IN PROGRESS|CONNECTING|PREPARING QR/;
  var OK_TAGS = /^(ELIGIBLE|ACCEPTED|COMMAND ACCEPTED|SIGNED IN|READY|READY TO UNLOCK)$/;
  var ERR_TAGS = /NOT APPROVED|CHECK FAILED|TRY AGAIN|QR EXPIRED|ACTION NEEDED/;
  function deviceMode({ connected, signedIn, alreadyUnlocked, outcome }, tag, readyPanelOpen) {
    let mode = connected ? signedIn ? "signed" : "fastboot" : "off";
    if (/CHECKING/.test(tag)) mode = "check";
    if (/ELIGIBLE/.test(tag)) mode = "ok";
    if (/NOT APPROVED|CHECK FAILED/.test(tag)) mode = "deny";
    if (/REQUESTING|READY TO UNLOCK|IN PROGRESS/.test(tag) || readyPanelOpen) mode = "lock";
    if (outcome === "accepted" || alreadyUnlocked) mode = "done";
    if (!connected && mode !== "done") mode = "off";
    return mode;
  }
  function tagTone(tag) {
    if (BUSY_TAGS.test(tag)) return "busy";
    if (ERR_TAGS.test(tag)) return "err";
    if (OK_TAGS.test(tag)) return "ok";
    return "";
  }
  var OFF_COPY = { 1: "Sign in to begin", 2: "Waiting for FASTBOOT", 3: "Connect over USB", 4: "Reconnect the phone", 5: "Reconnect to check" };
  function screenCopy(mode, { step, code, busy }) {
    switch (mode) {
      case "fastboot":
        return ["FASTBOOT", code || "Connected"];
      case "signed":
        return ["FASTBOOT", code ? `${code} \xB7 signed in` : "Signed in"];
      case "check":
        return ["CHECKING", "Asking Xiaomi\u2026"];
      case "ok":
        return ["ELIGIBLE", "Ready for authorization"];
      case "deny":
        return ["NOT APPROVED", "See Xiaomi\u2019s response"];
      case "lock":
        return [busy ? "UNLOCKING" : "AUTHORIZED", busy ? "Keep the cable in" : "Confirm to unlock"];
      case "done":
        return ["UNLOCKED", "Bootloader unlocked"];
      default:
        return ["LOCKED", OFF_COPY[step] || "No device"];
    }
  }
  function initVisual(doc, controller2) {
    const win = doc.defaultView || window;
    const q = (s) => doc.querySelector(s);
    const stage = q("#device-stage");
    const section = q("#session");
    const main = q(".session-main");
    if (!stage || !main) return;
    const reduced = win.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const setAttr = (node, name, value) => {
      if (node && node.getAttribute(name) !== value) node.setAttribute(name, value);
    };
    const setText = (node, text) => {
      if (node && node.textContent !== text) node.textContent = text;
    };
    function sync() {
      const snap = controller2.snapshot();
      const tagNode = q("#flow-state-tag");
      const tag = (tagNode?.textContent || "").trim().toUpperCase();
      const status = q("#session-status")?.dataset.state || "idle";
      const step = Number(q("[data-guide-step][data-state='current']")?.dataset.guideStep || 1);
      const code = (q("#device-code")?.textContent || "").replace(/[—\s-]/g, "");
      const busy = status === "busy" || BUSY_TAGS.test(tag);
      const mode = deviceMode(snap, tag, !q("#unlock-ready-panel")?.hidden);
      setAttr(stage, "data-mode", mode);
      setAttr(stage, "data-step", String(step));
      setAttr(stage, "data-busy", String(busy));
      setAttr(stage, "data-connected", String(Boolean(snap.connected)));
      setAttr(section, "data-busy", String(busy));
      const [title, sub] = screenCopy(mode, { step, code, busy });
      setText(q("#screen-mode"), title);
      setText(q("#screen-sub"), sub);
      setText(q("#screen-step"), mode === "done" ? "DONE" : `STEP ${step} / 5`);
      if (tagNode) setAttr(tagNode, "data-tone", tagTone(tag));
      q(".guide-progress")?.style.setProperty("--progress", String((step - 1) / 4));
    }
    controller2.subscribe(sync);
    doc.addEventListener("miunlock:state", sync);
    const watch = new MutationObserver(sync);
    watch.observe(main, { subtree: true, attributes: true, attributeFilter: ["data-state", "data-guide", "hidden"] });
    watch.observe(stage, { subtree: true, childList: true, characterData: true });
    sync();
    initQrReveal(doc, win, reduced);
    initStepTransitions(main, reduced);
    initTilt(stage, win, reduced);
    initHeader(doc, win);
    initReveal(doc, win, reduced);
  }
  function initQrReveal(doc, win, reduced) {
    const panel = doc.getElementById("qr-auth-panel");
    const frame = doc.getElementById("qr-code-frame");
    if (!panel || !frame) return;
    const small = win.matchMedia?.("(max-width: 860px)");
    let wasHidden = panel.hidden;
    new MutationObserver(() => {
      const shown = wasHidden && !panel.hidden;
      wasHidden = panel.hidden;
      if (!shown || !small?.matches) return;
      requestAnimationFrame(() => frame.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" }));
    }).observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  }
  function initStepTransitions(main, reduced) {
    if (reduced) return;
    let last = main.dataset.guide;
    new MutationObserver(() => {
      if (main.dataset.guide === last) return;
      last = main.dataset.guide;
      main.classList.remove("step-enter");
      void main.offsetWidth;
      main.classList.add("step-enter");
    }).observe(main, { attributes: true, attributeFilter: ["data-guide"] });
    main.addEventListener("animationend", (event) => {
      if (event.target.classList?.contains("guide-heading")) main.classList.remove("step-enter");
    });
  }
  function initTilt(stage, win, reduced) {
    if (reduced || !win.matchMedia?.("(hover: hover) and (pointer: fine)").matches) return;
    const phone = stage.querySelector(".dv-phone");
    if (!phone) return;
    let frame = 0;
    stage.addEventListener("pointermove", (event) => {
      const box = stage.getBoundingClientRect();
      const x = (event.clientX - box.left) / box.width - 0.5;
      const y = (event.clientY - box.top) / box.height - 0.5;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        phone.style.setProperty("--tilt-y", `${(x * 16).toFixed(2)}deg`);
        phone.style.setProperty("--tilt-x", `${(-y * 12).toFixed(2)}deg`);
      });
    });
    stage.addEventListener("pointerleave", () => {
      cancelAnimationFrame(frame);
      phone.style.removeProperty("--tilt-x");
      phone.style.removeProperty("--tilt-y");
    });
  }
  function initHeader(doc, win) {
    const bar = doc.getElementById("topbar");
    if (!bar) return;
    let ticking = false;
    const update = () => {
      ticking = false;
      bar.classList.toggle("scrolled", win.scrollY > 8);
    };
    win.addEventListener("scroll", () => {
      if (!ticking) {
        ticking = true;
        requestAnimationFrame(update);
      }
    }, { passive: true });
    update();
  }
  function initReveal(doc, win, reduced) {
    const items = [...doc.querySelectorAll("[data-reveal]")];
    if (reduced || !("IntersectionObserver" in win) || !items.length) return;
    const groups = /* @__PURE__ */ new Map();
    for (const item of items) {
      const siblings = groups.get(item.parentElement) || [];
      siblings.push(item);
      groups.set(item.parentElement, siblings);
      item.style.setProperty("--reveal-delay", `${Math.min(siblings.length - 1, 5) * 70}ms`);
    }
    const io = new win.IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-visible");
        io.unobserve(entry.target);
      }
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
    const fold = win.innerHeight;
    for (const item of items) {
      if (item.getBoundingClientRect().top < fold) item.classList.add("is-visible");
      else io.observe(item);
    }
    doc.documentElement.classList.add("reveal-ready");
  }

  // src/client/main.js
  var controller = startApp();
  initGuide(document, controller);
  initAccountDialog(document);
  window.__miunlockSnapshot = () => controller.snapshot();
  controller.subscribe(() => document.dispatchEvent(new CustomEvent("miunlock:state", { detail: controller.snapshot() })));
  initVisual(document, controller);
})();

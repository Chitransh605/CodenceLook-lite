
    /**
     * ============================================================================
     * KINETIC // BIOMETRIC KEYSTROKE DYNAMICS AUTHENTICATOR
     * Pure Vanilla JS — High-Resolution Timing Engine, Statistical Biometric Model,
     * LocalStorage Persistence, and Interactive HTML5 Canvas Visualizer.
     * ============================================================================
     */
    (function () {
      'use strict';

      /* --------------------------------------------------------------------------
       * CONSTANTS & CONFIGURATION
       * -------------------------------------------------------------------------- */
      const STORAGE_KEY = 'kinetic_biometric_profile_v1';
      const REQUIRED_SAMPLES = 3;
      const MIN_PASSPHRASE_LENGTH = 6;
      const MIN_STD_FLOOR_MS = 18; // Prevents over-penalizing ultra-consistent typists

      // Non-character / modifier keys to ignore during timing capture
      const IGNORED_KEYS = new Set([
        'Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Tab', 'Escape',
        'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
        'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'NumLock', 'ScrollLock',
        'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'
      ]);

      /* --------------------------------------------------------------------------
       * APPLICATION STATE
       * -------------------------------------------------------------------------- */
      const state = {
        phase: 'setup', // 'setup' | 'enroll' | 'verify'
        targetPassphrase: '',
        enrollmentSamples: [], // Array of { dwell: number[], flight: number[], avgDwell, avgFlight, wpm }
        profile: null, // Enrolled biometric template
        threshold: 70, // 40–92%
        chartMode: 'dwell', // 'dwell' | 'flight'
        history: [], // Past verification attempts
        activeAttempt: null, // Currently inspected attempt on canvas
        hoveredPointIndex: -1
      };

      /* --------------------------------------------------------------------------
       * DOM REFERENCES
       * -------------------------------------------------------------------------- */
      const dom = {
        globalStatusPill: document.getElementById('globalStatusPill'),
        globalStatusText: document.getElementById('globalStatusText'),
        resetProfileBtn: document.getElementById('resetProfileBtn'),
        authPanel: document.getElementById('authPanel'),
        phaseHeading: document.getElementById('phaseHeading'),
        phaseStepBadge: document.getElementById('phaseStepBadge'),

        // Views
        setupView: document.getElementById('setupView'),
        enrollView: document.getElementById('enrollView'),
        verifyView: document.getElementById('verifyView'),

        // Setup
        setupPassphraseInput: document.getElementById('setupPassphraseInput'),
        setupCharCount: document.getElementById('setupCharCount'),
        toggleSetupVis: document.getElementById('toggleSetupVis'),
        setupNotice: document.getElementById('setupNotice'),
        lockPassphraseBtn: document.getElementById('lockPassphraseBtn'),

        // Enrollment
        enrollProgressLabel: document.getElementById('enrollProgressLabel'),
        enrollStepBars: document.getElementById('enrollStepBars'),
        enrollCharStrip: document.getElementById('enrollCharStrip'),
        enrollTypingInput: document.getElementById('enrollTypingInput'),
        toggleEnrollVis: document.getElementById('toggleEnrollVis'),
        enrollNotice: document.getElementById('enrollNotice'),
        enrollFeedbackText: document.getElementById('enrollFeedbackText'),
        cancelEnrollBtn: document.getElementById('cancelEnrollBtn'),

        // Verification
        outcomeBanner: document.getElementById('outcomeBanner'),
        outcomeTitleText: document.getElementById('outcomeTitleText'),
        outcomeScoreTag: document.getElementById('outcomeScoreTag'),
        outcomeDescText: document.getElementById('outcomeDescText'),
        enrolledHint: document.getElementById('enrolledHint'),
        verifyTypingInput: document.getElementById('verifyTypingInput'),
        toggleVerifyVis: document.getElementById('toggleVerifyVis'),
        verifyNotice: document.getElementById('verifyNotice'),
        verifySubmitBtn: document.getElementById('verifySubmitBtn'),
        thresholdSlider: document.getElementById('thresholdSlider'),
        thresholdValueLabel: document.getElementById('thresholdValueLabel'),
        presetBtns: document.querySelectorAll('.preset-btn'),

        // Metrics
        metricConfidence: document.getElementById('metricConfidence'),
        metricConfidenceSub: document.getElementById('metricConfidenceSub'),
        metricDwell: document.getElementById('metricDwell'),
        metricDwellSub: document.getElementById('metricDwellSub'),
        metricFlight: document.getElementById('metricFlight'),
        metricFlightSub: document.getElementById('metricFlightSub'),
        metricWpm: document.getElementById('metricWpm'),
        metricWpmSub: document.getElementById('metricWpmSub'),

        // Chart & History
        tabBtns: document.querySelectorAll('.tab-btn'),
        canvasContainer: document.getElementById('canvasContainer'),
        canvas: document.getElementById('rhythmCanvas'),
        canvasTooltip: document.getElementById('canvasTooltip'),
        attemptLegendSwatch: document.getElementById('attemptLegendSwatch'),
        attemptLegendLabel: document.getElementById('attemptLegendLabel'),
        historyList: document.getElementById('historyList'),
        clearHistoryBtn: document.getElementById('clearHistoryBtn')
      };

      /* --------------------------------------------------------------------------
       * KEYSTROKE TIMING ENGINE
       * Captures high-resolution performance.now() timestamps for Dwell & Flight.
       * Handles overlapping key rollovers gracefully.
       * -------------------------------------------------------------------------- */
      class KeystrokeTimingEngine {
        constructor() {
          this.reset();
        }

        reset() {
          this.entries = []; // Ordered list of { char, code, downTime, upTime }
          this.pendingByCode = new Map(); // code -> queue of open entries
        }

        onKeyDown(event) {
          if (event.repeat) return false;
          if (IGNORED_KEYS.has(event.key)) return false;
          if (event.ctrlKey || event.metaKey || event.altKey) return false;
          if (event.key.length !== 1) return false;

          const now = performance.now();
          const entry = {
            char: event.key,
            code: event.code || event.key,
            downTime: now,
            upTime: null
          };
          this.entries.push(entry);

          if (!this.pendingByCode.has(entry.code)) {
            this.pendingByCode.set(entry.code, []);
          }
          this.pendingByCode.get(entry.code).push(entry);
          return true;
        }

        onKeyUp(event) {
          const code = event.code || event.key;
          const queue = this.pendingByCode.get(code);
          if (queue && queue.length > 0) {
            const entry = queue.shift();
            entry.upTime = performance.now();
            return true;
          }
          return false;
        }

        /**
         * Finalizes any still-held keys (e.g., if Enter was pressed rapidly)
         * and computes Dwell and Flight vectors plus WPM.
         */
        extractSample() {
          const now = performance.now();
          const n = this.entries.length;
          if (n === 0) return null;

          // Close any unclosed final keyup
          for (const entry of this.entries) {
            if (entry.upTime === null) {
              entry.upTime = Math.max(entry.downTime + 45, now);
            }
          }

          const dwell = [];
          const flight = [];

          for (let i = 0; i < n; i++) {
            const cur = this.entries[i];
            dwell.push(Math.max(1, cur.upTime - cur.downTime));

            if (i > 0) {
              const prev = this.entries[i - 1];
              // Primary Flight Time: Release-to-Press (can be negative on fast rollovers).
              // Fallback: Press-to-Press if previous release timestamp is missing.
              const rpFlight = prev.upTime !== null
                ? cur.downTime - prev.upTime
                : cur.downTime - prev.downTime;
              flight.push(rpFlight);
            }
          }

          const totalDurationMs = Math.max(1, this.entries[n - 1].upTime - this.entries[0].downTime);
          const avgDwell = mean(dwell);
          const avgFlight = flight.length > 0 ? mean(flight) : 0;
          // Standard WPM: (characters / 5) / (minutes)
          const wpm = Math.round((n / 5) / (totalDurationMs / 60000));

          return {
            text: this.entries.map(e => e.char).join(''),
            dwell,
            flight,
            avgDwell,
            avgFlight,
            wpm: Math.min(250, Math.max(5, wpm))
          };
        }
      }

      const enrollEngine = new KeystrokeTimingEngine();
      const verifyEngine = new KeystrokeTimingEngine();

      /* --------------------------------------------------------------------------
       * STATISTICAL BIOMETRIC UTILITIES
       * -------------------------------------------------------------------------- */
      function mean(arr) {
        if (!arr || arr.length === 0) return 0;
        return arr.reduce((a, b) => a + b, 0) / arr.length;
      }

      function stdDev(arr, avg) {
        if (!arr || arr.length < 2) return MIN_STD_FLOOR_MS;
        const m = avg !== undefined ? avg : mean(arr);
        const variance = arr.reduce((sum, val) => sum + Math.pow(val - m, 2), 0) / arr.length;
        return Math.max(MIN_STD_FLOOR_MS, Math.sqrt(variance));
      }

      /**
       * Builds the enrolled biometric template from the 5 clean samples.
       */
      function buildBiometricProfile(passphrase, samples) {
        const charLen = passphrase.length;
        const digraphLen = charLen - 1;

        const dwellMean = [];
        const dwellStd = [];
        for (let i = 0; i < charLen; i++) {
          const vals = samples.map(s => s.dwell[i]);
          const m = mean(vals);
          dwellMean.push(m);
          dwellStd.push(stdDev(vals, m));
        }

        const flightMean = [];
        const flightStd = [];
        for (let i = 0; i < digraphLen; i++) {
          const vals = samples.map(s => s.flight[i]);
          const m = mean(vals);
          flightMean.push(m);
          flightStd.push(stdDev(vals, m));
        }

        return {
          passphrase,
          dwellMean,
          dwellStd,
          flightMean,
          flightStd,
          avgDwell: mean(samples.map(s => s.avgDwell)),
          avgFlight: mean(samples.map(s => s.avgFlight)),
          avgWpm: Math.round(mean(samples.map(s => s.wpm))),
          enrolledAt: new Date().toISOString()
        };
      }

      /**
       * Evaluates a verification sample against the enrolled biometric profile.
       * Uses normalized Z-score Manhattan distance across Dwell (45%) & Flight (55%).
       */
      function evaluateBiometricMatch(sample, profile) {
        const dwellZ = sample.dwell.map((val, i) =>
          Math.abs(val - profile.dwellMean[i]) / profile.dwellStd[i]
        );
        const flightZ = sample.flight.map((val, i) =>
          Math.abs(val - profile.flightMean[i]) / profile.flightStd[i]
        );

        const meanDwellZ = mean(dwellZ);
        const meanFlightZ = mean(flightZ);
        const combinedZ = (meanDwellZ * 0.45) + (meanFlightZ * 0.55);

        // Smooth exponential decay from Z-distance to 0–100% confidence
        const rawScore = 100 * Math.exp(-0.38 * Math.max(0, combinedZ - 0.35));
        const confidence = Math.max(0, Math.min(100, Math.round(rawScore)));

        return {
          confidence,
          combinedZ,
          dwellZ,
          flightZ
        };
      }

      /* --------------------------------------------------------------------------
       * PERSISTENCE (LocalStorage)
       * -------------------------------------------------------------------------- */
      function saveProfile(profile) {
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(profile));
        } catch (err) {
          console.warn('Unable to persist profile to localStorage:', err);
        }
      }

      function loadProfile() {
        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          if (parsed && parsed.passphrase && Array.isArray(parsed.dwellMean)) {
            return parsed;
          }
        } catch (err) {
          console.warn('Failed to parse stored profile:', err);
        }
        return null;
      }

      function clearProfile() {
        try {
          localStorage.removeItem(STORAGE_KEY);
        } catch (err) {
          console.warn('Failed to clear localStorage:', err);
        }
      }

      /* --------------------------------------------------------------------------
       * UI PHASE MANAGEMENT
       * -------------------------------------------------------------------------- */
      function setPhase(newPhase) {
        state.phase = newPhase;
        dom.setupView.classList.toggle('hidden', newPhase !== 'setup');
        dom.enrollView.classList.toggle('hidden', newPhase !== 'enroll');
        dom.verifyView.classList.toggle('hidden', newPhase !== 'verify');

        dom.authPanel.classList.remove('glow-emerald', 'glow-crimson', 'glow-amber');

        if (newPhase === 'setup') {
          dom.phaseHeading.textContent = 'PHASE 1 // PASSPHRASE SETUP';
          dom.phaseStepBadge.textContent = 'SETUP';
          dom.globalStatusPill.className = 'status-pill';
          dom.globalStatusText.textContent = 'UNENROLLED';
          dom.resetProfileBtn.classList.add('hidden');
          dom.setupPassphraseInput.focus();
        } else if (newPhase === 'enroll') {
          dom.phaseHeading.textContent = 'PHASE 2 // BIOMETRIC ENROLLMENT';
          dom.phaseStepBadge.textContent = 'ENROLLING';
          dom.globalStatusPill.className = 'status-pill enrolling';
          dom.globalStatusText.textContent = 'ENROLLING (0/5)';
          dom.resetProfileBtn.classList.remove('hidden');
          renderEnrollCharStrip('');
          updateEnrollProgressUI();
          dom.enrollTypingInput.focus();
        } else if (newPhase === 'verify') {
          dom.phaseHeading.textContent = 'PHASE 3 // BIOMETRIC VERIFICATION';
          dom.phaseStepBadge.textContent = 'ACTIVE';
          dom.globalStatusPill.className = 'status-pill enrolled';
          dom.globalStatusText.textContent = 'PROFILE ENROLLED';
          dom.resetProfileBtn.classList.remove('hidden');
          dom.enrolledHint.textContent = `${state.profile.passphrase.length} chars enrolled`;
          updateBaselineMetrics();
          dom.verifyTypingInput.focus();
        }

        drawRhythmChart();
      }

      function showNotice(el, message, type = 'warn') {
        el.textContent = message;
        el.className = `inline-notice ${type} show`;
      }

      function hideNotice(el) {
        el.className = 'inline-notice';
      }

      function toggleInputVisibility(inputEl) {
        inputEl.type = inputEl.type === 'password' ? 'text' : 'password';
      }

      /* --------------------------------------------------------------------------
       * PHASE 1: SETUP HANDLERS
       * -------------------------------------------------------------------------- */
      dom.setupPassphraseInput.addEventListener('input', () => {
        const len = dom.setupPassphraseInput.value.length;
        dom.setupCharCount.textContent = `${len} char${len === 1 ? '' : 's'}`;
        hideNotice(dom.setupNotice);
      });

      dom.toggleSetupVis.addEventListener('click', () => toggleInputVisibility(dom.setupPassphraseInput));
      dom.toggleEnrollVis.addEventListener('click', () => toggleInputVisibility(dom.enrollTypingInput));
      dom.toggleVerifyVis.addEventListener('click', () => toggleInputVisibility(dom.verifyTypingInput));

      document.querySelectorAll('.chip[data-fill]').forEach(chip => {
        chip.addEventListener('click', () => {
          dom.setupPassphraseInput.value = chip.dataset.fill;
          dom.setupCharCount.textContent = `${chip.dataset.fill.length} chars`;
          hideNotice(dom.setupNotice);
          dom.setupPassphraseInput.focus();
        });
      });

      function startEnrollment() {
        const val = dom.setupPassphraseInput.value;
        if (val.length < MIN_PASSPHRASE_LENGTH) {
          showNotice(dom.setupNotice, `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`);
          dom.setupPassphraseInput.classList.add('error-shake');
          setTimeout(() => dom.setupPassphraseInput.classList.remove('error-shake'), 350);
          return;
        }
        state.targetPassphrase = val;
        state.enrollmentSamples = [];
        enrollEngine.reset();
        dom.enrollTypingInput.value = '';
        dom.enrollFeedbackText.textContent = 'Awaiting Sample 1... Type at your natural, comfortable rhythm.';
        hideNotice(dom.enrollNotice);
        setPhase('enroll');
      }

      dom.lockPassphraseBtn.addEventListener('click', startEnrollment);
      dom.setupPassphraseInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          startEnrollment();
        }
      });

      /* --------------------------------------------------------------------------
       * PHASE 2: ENROLLMENT HANDLERS
       * -------------------------------------------------------------------------- */
      function renderEnrollCharStrip(typedText) {
        const target = state.targetPassphrase;
        dom.enrollCharStrip.innerHTML = '';
        for (let i = 0; i < target.length; i++) {
          const span = document.createElement('span');
          span.className = 'char-box';
          span.textContent = target[i] === ' ' ? '␣' : target[i];
          if (i < typedText.length) {
            span.classList.add('typed');
          } else if (i === typedText.length) {
            span.classList.add('current');
          }
          dom.enrollCharStrip.appendChild(span);
        }
      }

      function updateEnrollProgressUI() {
        const count = state.enrollmentSamples.length;
        const currentStep = Math.min(REQUIRED_SAMPLES, count + 1);
        dom.enrollProgressLabel.textContent = `Sample ${currentStep} of ${REQUIRED_SAMPLES}`;
        dom.globalStatusText.textContent = `ENROLLING (${count}/${REQUIRED_SAMPLES})`;

        const bars = dom.enrollStepBars.querySelectorAll('.step-bar');
        bars.forEach((bar, idx) => {
          bar.className = 'step-bar';
          if (idx < count) bar.classList.add('done');
          else if (idx === count) bar.classList.add('active');
        });
      }

      function resetCurrentEnrollAttempt(reason) {
        enrollEngine.reset();
        dom.enrollTypingInput.value = '';
        renderEnrollCharStrip('');
        showNotice(dom.enrollNotice, reason, 'warn');
        dom.enrollTypingInput.classList.add('error-shake');
        setTimeout(() => dom.enrollTypingInput.classList.remove('error-shake'), 320);
      }

      function commitEnrollmentSample() {
        const sample = enrollEngine.extractSample();
        if (!sample || sample.text !== state.targetPassphrase) {
          resetCurrentEnrollAttempt('Sample mismatch — timing buffer reset. Please retype cleanly.');
          return;
        }

        state.enrollmentSamples.push(sample);
        enrollEngine.reset();
        dom.enrollTypingInput.value = '';
        renderEnrollCharStrip('');
        hideNotice(dom.enrollNotice);

        dom.enrollFeedbackText.innerHTML =
          `Sample ${state.enrollmentSamples.length} captured: ` +
          `<strong style="color:var(--accent-cyan)">${sample.wpm} WPM</strong> &bull; ` +
          `Dwell <strong>${Math.round(sample.avgDwell)}ms</strong> &bull; ` +
          `Flight <strong>${Math.round(sample.avgFlight)}ms</strong>`;

        updateEnrollProgressUI();

        // Update live telemetry cards during enrollment
        dom.metricDwell.textContent = `${Math.round(sample.avgDwell)} ms`;
        dom.metricFlight.textContent = `${Math.round(sample.avgFlight)} ms`;
        dom.metricWpm.textContent = `${sample.wpm} WPM`;

        if (state.enrollmentSamples.length >= REQUIRED_SAMPLES) {
          state.profile = buildBiometricProfile(state.targetPassphrase, state.enrollmentSamples);
          saveProfile(state.profile);
          state.activeAttempt = null;
          state.history = [];
          renderHistory();
          setPhase('verify');
        }
      }

      dom.enrollTypingInput.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          resetCurrentEnrollAttempt('Backspace detected — sample reset to keep timing clean.');
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (dom.enrollTypingInput.value === state.targetPassphrase) {
            commitEnrollmentSample();
          }
          return;
        }
        enrollEngine.onKeyDown(e);
      });

      dom.enrollTypingInput.addEventListener('input', () => {
        const val = dom.enrollTypingInput.value;
        if (!state.targetPassphrase.startsWith(val)) {
          resetCurrentEnrollAttempt('Typo detected — sample reset. Please type the exact passphrase.');
          return;
        }
        hideNotice(dom.enrollNotice);
        renderEnrollCharStrip(val);
      });

      dom.enrollTypingInput.addEventListener('keyup', (e) => {
        enrollEngine.onKeyUp(e);
        // Auto-capture once the final character is released
        if (
          dom.enrollTypingInput.value === state.targetPassphrase &&
          enrollEngine.entries.length === state.targetPassphrase.length
        ) {
          commitEnrollmentSample();
        }
      });

      dom.cancelEnrollBtn.addEventListener('click', () => {
        enrollEngine.reset();
        state.enrollmentSamples = [];
        setPhase('setup');
      });

      /* --------------------------------------------------------------------------
       * PHASE 3: VERIFICATION HANDLERS
       * -------------------------------------------------------------------------- */
      function resetVerifyBuffer(noticeMsg) {
        verifyEngine.reset();
        dom.verifyTypingInput.value = '';
        if (noticeMsg) {
          showNotice(dom.verifyNotice, noticeMsg, 'warn');
        }
      }

      dom.verifyTypingInput.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          resetVerifyBuffer('Backspace detected — timing buffer reset for clean verification.');
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          runVerification();
          return;
        }
        hideNotice(dom.verifyNotice);
        verifyEngine.onKeyDown(e);
      });

      dom.verifyTypingInput.addEventListener('keyup', (e) => {
        verifyEngine.onKeyUp(e);
      });

      dom.verifySubmitBtn.addEventListener('click', runVerification);

      function runVerification() {
        if (!state.profile) return;
        const typedText = dom.verifyTypingInput.value;
        if (!typedText) {
          showNotice(dom.verifyNotice, 'Please type your passphrase first.', 'warn');
          return;
        }

        const sample = verifyEngine.extractSample();
        verifyEngine.reset();
        dom.verifyTypingInput.value = '';
        hideNotice(dom.verifyNotice);

        const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

        // Outcome 3: INVALID PASSPHRASE
        if (typedText !== state.profile.passphrase || !sample || sample.dwell.length !== state.profile.passphrase.length) {
          const attemptRecord = {
            id: Date.now(),
            timestamp,
            status: 'invalid',
            confidence: 0,
            threshold: state.threshold,
            sample: null
          };
          state.history.unshift(attemptRecord);
          displayVerificationOutcome(attemptRecord);
          renderHistory();
          return;
        }

        // Evaluate Biometric Rhythm
        const evalResult = evaluateBiometricMatch(sample, state.profile);
        const isVerified = evalResult.confidence >= state.threshold;

        const attemptRecord = {
          id: Date.now(),
          timestamp,
          status: isVerified ? 'verified' : 'impostor',
          confidence: evalResult.confidence,
          combinedZ: evalResult.combinedZ,
          dwellZ: evalResult.dwellZ,
          flightZ: evalResult.flightZ,
          threshold: state.threshold,
          sample
        };

        state.history.unshift(attemptRecord);
        state.activeAttempt = attemptRecord;

        displayVerificationOutcome(attemptRecord);
        renderHistory();
        drawRhythmChart();
      }

      function displayVerificationOutcome(record) {
        dom.authPanel.classList.remove('glow-emerald', 'glow-crimson', 'glow-amber');
        dom.outcomeBanner.className = `outcome-banner ${record.status}`;

        if (record.status === 'verified') {
          dom.authPanel.classList.add('glow-emerald');
          dom.outcomeTitleText.textContent = 'VERIFIED // BIOMETRIC MATCH';
          dom.outcomeScoreTag.textContent = `${record.confidence}%`;
          dom.outcomeDescText.textContent =
            `Passphrase and typing cadence match enrolled profile (required ≥ ${record.threshold}%).`;
        } else if (record.status === 'impostor') {
          dom.authPanel.classList.add('glow-crimson');
          dom.outcomeTitleText.textContent = 'IMPOSTOR DETECTED // RHYTHM MISMATCH';
          dom.outcomeScoreTag.textContent = `${record.confidence}%`;
          dom.outcomeDescText.textContent =
            `Passphrase text is 100% correct, but keystroke rhythm fell below the ${record.threshold}% threshold.`;
        } else {
          dom.authPanel.classList.add('glow-amber');
          dom.outcomeTitleText.textContent = 'INVALID PASSPHRASE';
          dom.outcomeScoreTag.textContent = '0%';
          dom.outcomeDescText.textContent =
            'Entered text does not match the enrolled passphrase. Biometric rhythm was not accepted.';
        }

        // Update Telemetry Cards
        dom.metricConfidence.textContent = `${record.confidence}%`;
        dom.metricConfidence.className =
          `metric-value ${record.status === 'verified' ? 'emerald' : record.status === 'impostor' ? 'crimson' : 'cyan'}`;
        dom.metricConfidenceSub.textContent = `Threshold: ${record.threshold}%`;

        if (record.sample) {
          dom.metricDwell.textContent = `${Math.round(record.sample.avgDwell)} ms`;
          dom.metricFlight.textContent = `${Math.round(record.sample.avgFlight)} ms`;
          dom.metricWpm.textContent = `${record.sample.wpm} WPM`;
        }
      }

      function updateBaselineMetrics() {
        if (!state.profile) return;
        dom.metricDwellSub.textContent = `Baseline: ${Math.round(state.profile.avgDwell)} ms`;
        dom.metricFlightSub.textContent = `Baseline: ${Math.round(state.profile.avgFlight)} ms`;
        dom.metricWpmSub.textContent = `Baseline: ${state.profile.avgWpm} WPM`;
        dom.metricConfidenceSub.textContent = `Threshold: ${state.threshold}%`;
      }

      /* --------------------------------------------------------------------------
       * SENSITIVITY CONTROLS
       * -------------------------------------------------------------------------- */
      function setThreshold(val) {
        state.threshold = Number(val);
        dom.thresholdSlider.value = state.threshold;
        dom.thresholdValueLabel.textContent = `${state.threshold}%`;
        dom.metricConfidenceSub.textContent = `Threshold: ${state.threshold}%`;

        dom.presetBtns.forEach(btn => {
          btn.classList.toggle('active', Number(btn.dataset.threshold) === state.threshold);
        });
      }

      dom.thresholdSlider.addEventListener('input', (e) => setThreshold(e.target.value));
      dom.presetBtns.forEach(btn => {
        btn.addEventListener('click', () => setThreshold(btn.dataset.threshold));
      });

      /* --------------------------------------------------------------------------
       * RESET / RE-ENROLL & HISTORY LOG
       * -------------------------------------------------------------------------- */
      dom.resetProfileBtn.addEventListener('click', () => {
        clearProfile();
        state.profile = null;
        state.enrollmentSamples = [];
        state.history = [];
        state.activeAttempt = null;
        enrollEngine.reset();
        verifyEngine.reset();
        dom.setupPassphraseInput.value = '';
        dom.setupCharCount.textContent = '0 chars';
        dom.metricConfidence.textContent = '--%';
        dom.metricConfidence.className = 'metric-value cyan';
        dom.metricDwell.textContent = '-- ms';
        dom.metricDwellSub.textContent = 'Baseline: -- ms';
        dom.metricFlight.textContent = '-- ms';
        dom.metricFlightSub.textContent = 'Baseline: -- ms';
        dom.metricWpm.textContent = '-- WPM';
        dom.metricWpmSub.textContent = 'Baseline: -- WPM';
        renderHistory();
        setPhase('setup');
      });

      dom.clearHistoryBtn.addEventListener('click', () => {
        state.history = [];
        state.activeAttempt = null;
        renderHistory();
        drawRhythmChart();
      });

      function renderHistory() {
        if (state.history.length === 0) {
          dom.historyList.innerHTML = '<div class="empty-state">No verification attempts recorded yet.</div>';
          return;
        }

        dom.historyList.innerHTML = '';
        state.history.forEach((item) => {
          const row = document.createElement('div');
          row.className = 'history-item';
          if (state.activeAttempt && state.activeAttempt.id === item.id) {
            row.classList.add('selected');
          }

          const statusLabel =
            item.status === 'verified' ? 'VERIFIED' :
            item.status === 'impostor' ? 'IMPOSTOR' : 'INVALID';

          const metricsText = item.sample
            ? `${item.confidence}% &bull; ${item.sample.wpm} WPM &bull; D:${Math.round(item.sample.avgDwell)}ms F:${Math.round(item.sample.avgFlight)}ms`
            : 'Text mismatch';

          row.innerHTML = `
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="badge ${item.status}">${statusLabel}</span>
              <span style="color:var(--text-muted);">${item.timestamp}</span>
            </div>
            <div style="color:var(--text-secondary);">${metricsText}</div>
          `;

          if (item.sample) {
            row.title = 'Click to inspect this attempt on the Rhythm Signature Chart';
            row.addEventListener('click', () => {
              state.activeAttempt = item;
              displayVerificationOutcome(item);
              renderHistory();
              drawRhythmChart();
            });
          }

          dom.historyList.appendChild(row);
        });
      }

      /* --------------------------------------------------------------------------
       * INTERACTIVE HTML5 CANVAS RHYTHM SIGNATURE CHART
       * -------------------------------------------------------------------------- */
      dom.tabBtns.forEach(btn => {
        btn.addEventListener('click', () => {
          state.chartMode = btn.dataset.chartMode;
          dom.tabBtns.forEach(b => b.classList.toggle('active', b === btn));
          drawRhythmChart();
        });
      });

      let chartPointsCache = []; // Stores screen coordinates for hover/touch tooltips

      function drawRhythmChart() {
        const canvas = dom.canvas;
        const container = dom.canvasContainer;
        const rect = container.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;

        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.floor(rect.width * dpr);
        canvas.height = Math.floor(rect.height * dpr);

        const ctx = canvas.getContext('2d');
        ctx.scale(dpr, dpr);

        const W = rect.width;
        const H = rect.height;
        ctx.clearRect(0, 0, W, H);

        // If no enrolled profile yet, show placeholder state
        if (!state.profile) {
          ctx.fillStyle = '#64748b';
          ctx.font = '600 13px "JetBrains Mono", monospace';
          ctx.textAlign = 'center';
          ctx.fillText('COMPLETE 5-SAMPLE ENROLLMENT TO GENERATE BIOMETRIC SIGNATURE', W / 2, H / 2);
          chartPointsCache = [];
          return;
        }

        const isDwell = state.chartMode === 'dwell';
        const means = isDwell ? state.profile.dwellMean : state.profile.flightMean;
        const stds = isDwell ? state.profile.dwellStd : state.profile.flightStd;
        const attemptVals = state.activeAttempt && state.activeAttempt.sample
          ? (isDwell ? state.activeAttempt.sample.dwell : state.activeAttempt.sample.flight)
          : null;
        const zScores = state.activeAttempt
          ? (isDwell ? state.activeAttempt.dwellZ : state.activeAttempt.flightZ)
          : null;

        const chars = state.profile.passphrase.split('');
        const labels = isDwell
          ? chars.map(c => (c === ' ' ? '␣' : c))
          : chars.slice(0, -1).map((c, i) => `${c === ' ' ? '␣' : c}→${chars[i + 1] === ' ' ? '␣' : chars[i + 1]}`);

        const count = means.length;
        const pad = { top: 24, right: 24, bottom: 38, left: 52 };
        const plotW = W - pad.left - pad.right;
        const plotH = H - pad.top - pad.bottom;

        // Compute Y range across baseline band + attempt values
        let minVal = Infinity;
        let maxVal = -Infinity;
        for (let i = 0; i < count; i++) {
          minVal = Math.min(minVal, means[i] - 1.8 * stds[i]);
          maxVal = Math.max(maxVal, means[i] + 1.8 * stds[i]);
          if (attemptVals) {
            minVal = Math.min(minVal, attemptVals[i]);
            maxVal = Math.max(maxVal, attemptVals[i]);
          }
        }
        if (isDwell) minVal = Math.max(0, minVal - 15);
        else minVal -= 20;
        maxVal += 25;
        if (maxVal - minVal < 60) maxVal = minVal + 60;

        const xFor = (i) => count === 1 ? pad.left + plotW / 2 : pad.left + (i / (count - 1)) * plotW;
        const yFor = (v) => pad.top + plotH - ((v - minVal) / (maxVal - minVal)) * plotH;

        // Draw horizontal gridlines & Y-axis labels
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.1)';
        ctx.lineWidth = 1;
        ctx.fillStyle = '#64748b';
        ctx.font = '11px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';

        const gridSteps = 4;
        for (let g = 0; g <= gridSteps; g++) {
          const val = minVal + (g / gridSteps) * (maxVal - minVal);
          const y = yFor(val);
          ctx.beginPath();
          ctx.moveTo(pad.left, y);
          ctx.lineTo(W - pad.right, y);
          ctx.stroke();
          ctx.fillText(`${Math.round(val)}ms`, pad.left - 8, y);
        }

        // Draw Enrolled Variance Band (mean ± 1.5 * std)
        ctx.beginPath();
        for (let i = 0; i < count; i++) {
          const x = xFor(i);
          const yUpper = yFor(means[i] + 1.5 * stds[i]);
          if (i === 0) ctx.moveTo(x, yUpper);
          else ctx.lineTo(x, yUpper);
        }
        for (let i = count - 1; i >= 0; i--) {
          const x = xFor(i);
          const yLower = yFor(means[i] - 1.5 * stds[i]);
          ctx.lineTo(x, yLower);
        }
        ctx.closePath();
        ctx.fillStyle = 'rgba(34, 211, 238, 0.13)';
        ctx.fill();

        // Draw Enrolled Baseline Mean Curve
        ctx.beginPath();
        for (let i = 0; i < count; i++) {
          const x = xFor(i);
          const y = yFor(means[i]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);

        // Draw Attempt Curve (if present)
        const attemptColor = state.activeAttempt && state.activeAttempt.status === 'impostor'
          ? '#f43f5e'
          : '#10b981';

        dom.attemptLegendSwatch.style.background = attemptColor;
        dom.attemptLegendLabel.textContent = state.activeAttempt
          ? `Attempt (${state.activeAttempt.confidence}% — ${state.activeAttempt.timestamp})`
          : 'Latest Attempt';

        if (attemptVals) {
          ctx.beginPath();
          for (let i = 0; i < count; i++) {
            const x = xFor(i);
            const y = yFor(attemptVals[i]);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = attemptColor;
          ctx.lineWidth = 2.5;
          ctx.stroke();
        }

        // Draw Nodes & X-axis labels + populate hover cache
        chartPointsCache = [];
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.font = '11px "JetBrains Mono", monospace';

        for (let i = 0; i < count; i++) {
          const x = xFor(i);
          const yBase = yFor(means[i]);
          const yAtt = attemptVals ? yFor(attemptVals[i]) : null;

          // Baseline dot
          ctx.beginPath();
          ctx.arc(x, yBase, 3.5, 0, Math.PI * 2);
          ctx.fillStyle = '#22d3ee';
          ctx.fill();

          // Attempt dot
          if (yAtt !== null) {
            ctx.beginPath();
            ctx.arc(x, yAtt, state.hoveredPointIndex === i ? 6.5 : 4.5, 0, Math.PI * 2);
            ctx.fillStyle = attemptColor;
            ctx.fill();
            ctx.strokeStyle = '#050810';
            ctx.lineWidth = 1.5;
            ctx.stroke();
          }

          // X-axis label (skip some if very dense)
          const step = count > 18 ? 2 : 1;
          if (i % step === 0 || i === count - 1) {
            ctx.fillStyle = state.hoveredPointIndex === i ? '#f1f5f9' : '#94a3b8';
            ctx.fillText(labels[i], x, H - pad.bottom + 10);
          }

          chartPointsCache.push({
            index: i,
            x,
            y: yAtt !== null ? yAtt : yBase,
            label: labels[i],
            mean: means[i],
            std: stds[i],
            attempt: attemptVals ? attemptVals[i] : null,
            z: zScores ? zScores[i] : null
          });
        }
      }

      /* Canvas Hover / Touch Inspection */
      function handleCanvasPointer(clientX, clientY) {
        if (chartPointsCache.length === 0) return;
        const rect = dom.canvas.getBoundingClientRect();
        const mx = clientX - rect.left;

        let closest = null;
        let minDist = 28;
        for (const pt of chartPointsCache) {
          const d = Math.abs(pt.x - mx);
          if (d < minDist) {
            minDist = d;
            closest = pt;
          }
        }

        if (closest) {
          if (state.hoveredPointIndex !== closest.index) {
            state.hoveredPointIndex = closest.index;
            drawRhythmChart();
          }
          const tip = dom.canvasTooltip;
          let html = `<div style="color:#22d3ee;font-weight:700;margin-bottom:3px;">Key: ${closest.label}</div>`;
          html += `<div>Baseline: ${Math.round(closest.mean)}ms &plusmn; ${Math.round(closest.std)}ms</div>`;
          if (closest.attempt !== null) {
            html += `<div>Attempt: <strong>${Math.round(closest.attempt)}ms</strong> (Z=${closest.z.toFixed(2)})</div>`;
          }
          tip.innerHTML = html;
          tip.style.display = 'block';

          const tipX = Math.min(rect.width - 175, Math.max(8, closest.x + 10));
          const tipY = Math.max(8, closest.y - 54);
          tip.style.left = `${tipX}px`;
          tip.style.top = `${tipY}px`;
        } else {
          hideCanvasTooltip();
        }
      }

      function hideCanvasTooltip() {
        if (state.hoveredPointIndex !== -1) {
          state.hoveredPointIndex = -1;
          drawRhythmChart();
        }
        dom.canvasTooltip.style.display = 'none';
      }

      dom.canvas.addEventListener('mousemove', (e) => handleCanvasPointer(e.clientX, e.clientY));
      dom.canvas.addEventListener('mouseleave', hideCanvasTooltip);
      dom.canvas.addEventListener('touchstart', (e) => {
        if (e.touches.length > 0) {
          handleCanvasPointer(e.touches[0].clientX, e.touches[0].clientY);
        }
      }, { passive: true });

      window.addEventListener('resize', drawRhythmChart);

      /* --------------------------------------------------------------------------
       * INITIALIZATION
       * -------------------------------------------------------------------------- */
      function init() {
        const saved = loadProfile();
        if (saved) {
          state.profile = saved;
          setPhase('verify');
        } else {
          setPhase('setup');
        }
      }

      init();
    })();
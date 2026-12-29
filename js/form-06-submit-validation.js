(function (window) {
    const FF = window.FranchiseForm = window.FranchiseForm || {};

    FF.readClerkBinding = function () {
        const auth = window.FranchiseAuth;
        const clerk = auth && auth.clerk;
        const userId = clerk && clerk.user && clerk.user.id ? String(clerk.user.id).trim() : '';
        const sessionId = clerk && clerk.session && clerk.session.id ? String(clerk.session.id).trim() : '';
        if (!userId || !sessionId) return null;
        return { userId, sessionId };
    };

    FF.currentAccountKey = async function () {
        const live = FF.readClerkBinding();
        if (live) return live.userId;
        const auth = window.FranchiseAuth;
        if (!auth) return '';
        const fromClerk = function (clerk) {
            return (clerk && clerk.user && clerk.session && clerk.user.id && clerk.session.id)
                ? String(clerk.user.id).trim()
                : '';
        };
        try {
            const clerk = typeof auth.init === 'function' ? await auth.init() : auth.clerk;
            const key = fromClerk(clerk);
            if (key) return key;
        } catch (_error) {}
        return '';
    };

    // Auto-save configuration
    FF.autoSaveConfig = {
        enabled: true,
        debounceMs: 300, // Wait 300ms after user stops typing
        periodicIntervalMs: 5000, // Save every 5 seconds as safety net
        debounceTimer: null,
        periodicTimer: null
    };

    // Debounced auto-save: saves after user stops typing
    FF.debounceAutoSave = function (form) {
        if (!form || !FF.autoSaveConfig.enabled) return;
        
        // Clear existing timer
        if (FF.autoSaveConfig.debounceTimer) {
            clearTimeout(FF.autoSaveConfig.debounceTimer);
        }
        
        // Set new timer
        FF.autoSaveConfig.debounceTimer = setTimeout(() => {
            if (typeof FF.saveFranchisorDraft === 'function') {
                FF.saveFranchisorDraft(form);
            }
        }, FF.autoSaveConfig.debounceMs);
    };

    // Start periodic auto-save as safety net
    FF.startPeriodicAutoSave = function (form) {
        if (!form || !FF.autoSaveConfig.enabled) return;
        
        // Clear existing periodic timer
        if (FF.autoSaveConfig.periodicTimer) {
            clearInterval(FF.autoSaveConfig.periodicTimer);
        }
        
        FF.autoSaveConfig.periodicTimer = setInterval(() => {
            if (typeof FF.saveFranchisorDraft === 'function') {
                FF.saveFranchisorDraft(form);
            }
        }, FF.autoSaveConfig.periodicIntervalMs);
    };

    // Stop periodic auto-save (cleanup)
    FF.stopPeriodicAutoSave = function () {
        if (FF.autoSaveConfig.periodicTimer) {
            clearInterval(FF.autoSaveConfig.periodicTimer);
            FF.autoSaveConfig.periodicTimer = null;
        }
        if (FF.autoSaveConfig.debounceTimer) {
            clearTimeout(FF.autoSaveConfig.debounceTimer);
            FF.autoSaveConfig.debounceTimer = null;
        }
    };

    FF.bindLiveValidation = function (form) {
        if (!form || typeof window.validateSpecificField !== 'function') return;

        const fields = form.querySelectorAll('input, select, textarea');
        fields.forEach((field) => {
            const type = (field.type || '').toLowerCase();
            const isSelectable = field.tagName === 'SELECT' || type === 'radio' || type === 'checkbox';

            field.addEventListener('blur', function () {
                window.validateSpecificField(this);
            });

            field.addEventListener('input', function () {
                this.classList.remove('is-valid', 'is-invalid');
                if (typeof window.removeErrorMsg === 'function') {
                    window.removeErrorMsg(this);
                }
            });

            if (isSelectable) {
                field.addEventListener('change', function () {
                    window.validateSpecificField(this);
                });
            }
        });

        const countryCodeField = form.querySelector('select[name="country_code"]');
        const whatsappField = form.querySelector('input[name="whatsapp"]');
        if (countryCodeField && whatsappField) {
            countryCodeField.addEventListener('change', function () {
                if ((whatsappField.value || '').trim() !== '') {
                    window.validateSpecificField(whatsappField);
                }
            });
        }
    };

    FF.submitToCloudflare = async function (formElement, type) {
        const btn = formElement.querySelector('button[type="submit"]');
        const originalText = btn ? btn.innerHTML : '';
        const feedback = FF.ensureSubmitFeedback(formElement);
        FF.setSubmitFeedback(feedback, '', '');
        if (btn) {
            btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Menyimpan...';
            btn.disabled = true;
        }

        try {
            const formData = new FormData(formElement);
            const data = Object.fromEntries(formData.entries());
            data.form_type = type;
            const authorityBox = formElement.querySelector('input[name="declare_authority"]');
            const truthBox = formElement.querySelector('input[name="declare_truth"]');
            if (authorityBox || truthBox) {
                data.declare_authority = Boolean(authorityBox && authorityBox.checked === true);
                data.declare_truth = Boolean(truthBox && truthBox.checked === true);
                const wordingEl = formElement.querySelector('input[name="wording_version"]');
                if (wordingEl) data.wording_version = wordingEl.value;
            }

            // Normalize WhatsApp number
            if (Object.prototype.hasOwnProperty.call(data, 'whatsapp')) {
                data.whatsapp = FF.normalizeWhatsappForSubmit(data.whatsapp, data.country_code);
            }

            // Uppercase PT/CV/UD in company name
            if (Object.prototype.hasOwnProperty.call(data, 'company_name') && data.company_name) {
                data.company_name = data.company_name.replace(/\b(pt|cv|ud)\b/gi, (match) => match.toUpperCase());
            }

            if (data.unclaimed_id) {
                data.form_type = 'claim';
            }

            const declarationChangedMessage = 'Akun berubah. Periksa data dan centang ulang kedua pernyataan.';
            const isNewBrandDeclaration = !data.unclaimed_id && Boolean(authorityBox || truthBox);
            const preSubmitEpoch = formElement.dataset ? String(formElement.dataset.declarationEpoch || '0') : '0';
            const preSubmitBoundAccount = formElement.dataset ? String(formElement.dataset.declarationAccount || '') : '';
            const preSubmitBoundSession = formElement.dataset ? String(formElement.dataset.declarationSession || '') : '';
            const preSubmitAuthAck = formElement.dataset ? String(formElement.dataset.declarationAuthAck || '') : '';
            const preSubmitTruthAck = formElement.dataset ? String(formElement.dataset.declarationTruthAck || '') : '';
            const preSubmitSavedBrand = formElement.dataset ? String(formElement.dataset.declarationBrand || '') : '';
            const preSubmitSavedVersion = formElement.dataset ? String(formElement.dataset.declarationVersion || '') : '';
            const preSubmitBrand = String(formElement.querySelector('input[name="brand_name"]')?.value || data.brand_name || '').trim();
            const preSubmitWording = String(formElement.querySelector('input[name="wording_version"]')?.value || data.wording_version || '').trim();
            const preSubmitAuthChecked = Boolean(authorityBox && authorityBox.checked === true);
            const preSubmitTruthChecked = Boolean(truthBox && truthBox.checked === true);
            const preSubmitLive = isNewBrandDeclaration ? FF.readClerkBinding() : null;

            if (isNewBrandDeclaration) {
                if (!preSubmitAuthChecked || !preSubmitTruthChecked) {
                    throw new Error('Centang kedua pernyataan sebelum mengirim.');
                }
                if (
                    !preSubmitLive ||
                    !preSubmitBoundAccount ||
                    !preSubmitBoundSession ||
                    preSubmitLive.userId !== preSubmitBoundAccount ||
                    preSubmitLive.sessionId !== preSubmitBoundSession ||
                    preSubmitAuthAck !== '1' ||
                    preSubmitTruthAck !== '1' ||
                    preSubmitSavedBrand !== preSubmitBrand ||
                    preSubmitSavedVersion !== preSubmitWording
                ) {
                    if (typeof FF.resetDeclarations === 'function') FF.resetDeclarations(formElement);
                    throw new Error(declarationChangedMessage);
                }
            }

            let authHeaders = {};
            if (window.FranchiseAuth && typeof window.FranchiseAuth.getAuthHeaders === 'function') {
                authHeaders = await window.FranchiseAuth.getAuthHeaders();
            }

            if (!authHeaders.Authorization) {
                throw new Error('Silakan login terlebih dahulu sebelum menyimpan data.');
            }

            if (isNewBrandDeclaration) {
                const postLive = FF.readClerkBinding();
                const postEpoch = formElement.dataset ? String(formElement.dataset.declarationEpoch || '0') : '0';
                const postBoundAccount = formElement.dataset ? String(formElement.dataset.declarationAccount || '') : '';
                const postBoundSession = formElement.dataset ? String(formElement.dataset.declarationSession || '') : '';
                const postAuthAck = formElement.dataset ? String(formElement.dataset.declarationAuthAck || '') : '';
                const postTruthAck = formElement.dataset ? String(formElement.dataset.declarationTruthAck || '') : '';
                const postSavedBrand = formElement.dataset ? String(formElement.dataset.declarationBrand || '') : '';
                const postSavedVersion = formElement.dataset ? String(formElement.dataset.declarationVersion || '') : '';
                const postBrand = String(formElement.querySelector('input[name="brand_name"]')?.value || '').trim();
                const postWording = String(formElement.querySelector('input[name="wording_version"]')?.value || '').trim();
                const postAuthChecked = Boolean(authorityBox && authorityBox.checked === true);
                const postTruthChecked = Boolean(truthBox && truthBox.checked === true);
                if (
                    !postLive ||
                    postLive.userId !== preSubmitBoundAccount ||
                    postLive.sessionId !== preSubmitBoundSession ||
                    postEpoch !== preSubmitEpoch ||
                    postBoundAccount !== preSubmitBoundAccount ||
                    postBoundSession !== preSubmitBoundSession ||
                    postAuthAck !== '1' ||
                    postTruthAck !== '1' ||
                    postSavedBrand !== preSubmitSavedBrand ||
                    postSavedVersion !== preSubmitSavedVersion ||
                    !postAuthChecked ||
                    !postTruthChecked ||
                    postBrand !== preSubmitBrand ||
                    postWording !== preSubmitWording
                ) {
                    if (typeof FF.resetDeclarations === 'function') FF.resetDeclarations(formElement);
                    throw new Error(declarationChangedMessage);
                }
                data.declare_authority = true;
                data.declare_truth = true;
                data.wording_version = preSubmitWording;
            }

            const requestHeaders = {
                'Content-Type': 'application/json',
                ...authHeaders,
                ...(isNewBrandDeclaration ? { 'X-Declaration-Subject': preSubmitBoundAccount } : {}),
            };
            const response = await fetch('/form-submit', {
                method: 'POST',
                headers: requestHeaders,
                body: JSON.stringify(data)
            });

            const result = await window.FranchiseFetch.readJson(response, 'Pendaftaran belum bisa dikirim.');
            if (result.success) {
                if (btn) btn.innerHTML = '<i class="fas fa-check"></i> Berhasil!';
                const nextTarget = FF.formSuccessNextUrl();
                const publishedText = result.message || 'Data tersimpan. Halaman usaha Anda akan tayang otomatis, biasanya dalam 24 jam. Lihat perkembangannya di Profil.';
                const successText = result.status === 'pending'
                    ? (data.form_type === 'claim' ? 'Klaim diterima untuk ditinjau admin. Listing tetap belum diklaim sampai kepemilikan diverifikasi.' : 'Pendaftaran brand tersimpan dan menunggu verifikasi admin. Kontak serta listing belum ditampilkan publik.')
                    : (result.status === 'published' ? publishedText : 'Data tersimpan. Anda bisa lanjut dari Profil atau kembali ke halaman sebelumnya.');
                FF.setSubmitFeedback(feedback, successText, 'success', {
                    actionLabel: nextTarget === '/profil/' ? 'Buka Profil' : 'Kembali ke peluang',
                    actionUrl: nextTarget
                });
                // Clear the saved copies now: the person may close the tab without pressing the button.
                FF.submissionDone = true;
                localStorage.removeItem('franchise_form_step');
                localStorage.removeItem('franchise_form_autosave');
                localStorage.removeItem('franchisee_form_step'); // Reset franchisee to Step 1
                localStorage.removeItem('franchisee_form_draft');
                if (typeof FF.clearFranchiseeDraft === 'function') FF.clearFranchiseeDraft();
                FF.clearClaimModeState();
                FF.clearFranchisorDraft();
                Swal.fire({
                    title: 'Berhasil!',
                    text: result.status === 'pending'
                        ? (data.form_type === 'claim' ? 'Klaim Anda menunggu verifikasi admin. Listing belum menjadi milik Anda.' : 'Brand Anda menunggu verifikasi admin sebelum listing diterbitkan.')
                        : (result.status === 'published' ? publishedText : 'Data Anda sudah tersimpan. Lanjutkan dari Profil atau kembali ke halaman sebelumnya.'),
                    icon: 'success',
                    confirmButtonText: nextTarget === '/profil/' ? 'Buka Profil' : 'Kembali ke peluang'
                }).then(() => {
                    window.location.href = nextTarget;
                });
            } else {
                if (result.error === 'DECLARATION_ACCOUNT_CHANGED' || result.error === 'WORDING_VERSION_CHANGED' || result.error === 'DECLARATION_REQUIRED' || result.error === 'DECLARATION_INVALID') {
                    if (typeof FF.resetDeclarations === 'function') FF.resetDeclarations(formElement);
                }
                if (result.field && typeof window.showErrorMsg === 'function') {
                    const fieldEl = formElement.querySelector(`[name="${result.field}"]`);
                    if (fieldEl) {
                        fieldEl.classList.add('is-invalid');
                        window.showErrorMsg(fieldEl, result.message || 'Periksa kembali isian ini.');
                    }
                }
                if (result.error === 'BRAND_ALREADY_LISTED' && typeof FF.renderExistingBrandNotice === 'function') {
                    FF.renderExistingBrandNotice(result.matches || []);
                    document.getElementById('franchisor-brand-name')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
                let errorMsg = result.message || result.error || 'Data belum bisa disimpan.';
                                if (result.details && result.details.fieldErrors) {
                                    const errEntries = Object.entries(result.details.fieldErrors);
                                    if (errEntries.length > 0) {
                                        const detailsText = errEntries
                                            .map(([field, errs]) => `${field}: ${Array.isArray(errs) ? errs.join(', ') : errs}`)
                                            .join('; ');
                                        errorMsg = `${errorMsg} (${detailsText})`;
                
                                        errEntries.forEach(([fieldName, errs]) => {
                                            const fieldEl = formElement.querySelector(`[name="${fieldName}"]`);
                                            if (fieldEl && typeof window.showErrorMsg === 'function') {
                                                fieldEl.classList.add('is-invalid');
                                                window.showErrorMsg(fieldEl, Array.isArray(errs) ? errs[0] : String(errs));
                                            }
                                        });
                                    }
                                }
                                throw Object.assign(new Error(errorMsg), {
                    action_url: result.action_url,
                    action_label: result.action_label,
                    action_hint: result.action_hint
                });
            }
        } catch (error) {
            const action = FF.submissionActionFromError(error);
            FF.setSubmitFeedback(feedback, error.message || 'Data belum bisa disimpan.', 'error', action);
            FF.showSubmitModal(error.message || 'Data belum bisa disimpan.', action);
            if (btn) {
                btn.innerHTML = originalText;
                btn.disabled = false;
            }
        }
    };

    FF.ensureSubmitFeedback = function (formElement) {
        let feedback = formElement.querySelector('[data-form-submit-feedback]');
        if (feedback) return feedback;
        feedback = document.createElement('div');
        feedback.className = 'form-submit-feedback';
        feedback.setAttribute('data-form-submit-feedback', '');
        feedback.setAttribute('role', 'status');
        feedback.setAttribute('aria-live', 'polite');
        formElement.insertBefore(feedback, formElement.firstElementChild || null);
        return feedback;
    };

    FF.setSubmitFeedback = function (feedback, message, type, action) {
        if (!feedback) return;
        feedback.className = 'form-submit-feedback' + (type ? ' is-' + type : '');
        feedback.textContent = '';
        if (!message && !action) {
            feedback.hidden = true;
            return;
        }
        feedback.hidden = false;

        const text = document.createElement('span');
        text.textContent = message || '';
        feedback.appendChild(text);

        if (action && action.hint) {
            const hint = document.createElement('small');
            hint.textContent = action.hint;
            feedback.appendChild(hint);
        }

        if (action && action.url && action.label) {
            const link = document.createElement('a');
            link.className = 'form-submit-feedback-cta';
            link.href = action.url;
            link.textContent = action.label;
            feedback.appendChild(link);
        }
    };

    FF.showSubmitModal = function (message, action) {
        if (!window.Swal || !message) return;
        Swal.fire({
            title: 'Data belum tersimpan',
            text: action && action.hint ? message + ' ' + action.hint : message,
            icon: 'error',
            confirmButtonText: action && action.label ? action.label : 'Mengerti',
            showCancelButton: Boolean(action && action.url),
            cancelButtonText: 'Tetap di halaman ini'
        }).then((result) => {
            if (result.isConfirmed && action && action.url) {
                window.location.href = action.url;
            }
        });
    };

    FF.submissionActionFromError = function (error) {
        if (error && error.action_url && error.action_label) {
            return {
                url: FF.withCurrentNext(error.action_url),
                label: error.action_label,
                hint: error.action_hint || ''
            };
        }
        const message = String(error && error.message ? error.message : '');
        if (/login|masuk/i.test(message)) {
            return {
                url: '/login/?next=' + encodeURIComponent(window.location.pathname + window.location.search + window.location.hash),
                label: 'Masuk dulu',
                hint: 'Setelah masuk, Anda akan kembali ke form ini.'
            };
        }
        return null;
    };

    FF.formSuccessNextUrl = function () {
        const params = new URLSearchParams(window.location.search);
        const next = params.get('next') || '';
        return next && next.startsWith('/') && !next.startsWith('//') ? next : '/profil/';
    };

    FF.withCurrentNext = function (url) {
        if (!url) return '';
        try {
            const parsed = new URL(url, window.location.origin);
            if (!parsed.searchParams.has('next')) {
                parsed.searchParams.set('next', window.location.pathname + window.location.search + window.location.hash);
            }
            return parsed.pathname + parsed.search + parsed.hash;
        } catch (_) {
            return url;
        }
    };

    FF.initFormSubmission = function () {
        const fForm = document.getElementById('franchiseeForm');
        const lForm = document.getElementById('franchiseListingForm');

        if (fForm) {
            fForm.noValidate = true;
            FF.bindLiveValidation(fForm);
            if (typeof FF.restoreFranchiseeDraft === 'function') {
                FF.restoreFranchiseeDraft(fForm);
            }

            const debouncedFranchiseeSave = () => {
                if (typeof FF.saveFranchiseeDraft === 'function') {
                    FF.saveFranchiseeDraft(fForm);
                }
            };
            fForm.addEventListener('input', debouncedFranchiseeSave);
            fForm.addEventListener('change', debouncedFranchiseeSave);

            fForm.addEventListener('submit', function (e) {
                e.preventDefault();
                if (typeof window.validateFranchiseeStep === 'function') {
                    if (!window.validateFranchiseeStep(1)) {
                        if (typeof window.franchiseePrevStep === 'function') {
                            window.franchiseePrevStep(2);
                        }
                        return;
                    }
                    if (!window.validateFranchiseeStep(2)) {
                        return;
                    }
                }
                FF.submitToCloudflare(this, 'FRANCHISEE');
            });
        }

        if (lForm) {
            lForm.noValidate = true;
            FF.bindLiveValidation(lForm);
            // Restore saved draft on page load
            FF.lastDraftRestored = FF.restoreFranchisorDraft(lForm) === true;
            if (typeof FF.resetDeclarations === 'function') FF.resetDeclarations(lForm);
            const brandNameField = lForm.querySelector('input[name="brand_name"]');
            if (brandNameField) {
                brandNameField.addEventListener('input', function () {
                    if (typeof FF.resetDeclarations === 'function') FF.resetDeclarations(lForm);
                });
            }
            const declarationBoxes = lForm.querySelectorAll('input[name="declare_authority"], input[name="declare_truth"]');
            const currentBrandForDecl = () => String(lForm.querySelector('input[name="brand_name"]')?.value || '').trim();
            const currentWordingForDecl = () => String(lForm.querySelector('input[name="wording_version"]')?.value || '').trim();
            const isClaimModeForDecl = () => Boolean(String(lForm.querySelector('[name="unclaimed_id"]')?.value || '').trim());
            const declarationChangedMsg = 'Akun berubah. Periksa data dan centang ulang kedua pernyataan.';
            const invalidateDecl = (message) => {
                if (typeof FF.resetDeclarations === 'function') FF.resetDeclarations(lForm);
                if (message) {
                    const fb = typeof FF.ensureSubmitFeedback === 'function' ? FF.ensureSubmitFeedback(lForm) : null;
                    if (fb && typeof FF.setSubmitFeedback === 'function') {
                        FF.setSubmitFeedback(fb, message, 'error');
                    }
                }
            };
            const syncDeclarationAvailability = () => {
                const claimMode = isClaimModeForDecl();
                const live = FF.readClerkBinding();
                declarationBoxes.forEach((box) => {
                    box.disabled = !claimMode && !live;
                });
                if (claimMode || !lForm.dataset) return;
                const existingAccount = String(lForm.dataset.declarationAccount || '');
                const existingSession = String(lForm.dataset.declarationSession || '');
                const authBox = lForm.querySelector('input[name="declare_authority"]');
                const truthBox = lForm.querySelector('input[name="declare_truth"]');
                const anyChecked = Boolean(authBox?.checked || truthBox?.checked);
                if (!live) {
                    if (anyChecked || existingAccount || existingSession) invalidateDecl(declarationChangedMsg);
                    return;
                }
                if ((existingAccount || existingSession) && (existingAccount !== live.userId || existingSession !== live.sessionId)) {
                    invalidateDecl(declarationChangedMsg);
                }
            };
            FF.syncDeclarationAvailability = syncDeclarationAvailability;
            const wordingField = lForm.querySelector('input[name="wording_version"]');
            if (wordingField && typeof wordingField.addEventListener === 'function') {
                wordingField.addEventListener('change', function () {
                    invalidateDecl('');
                });
            }
            let clerkUnsub = null;
            const attachClerkListener = () => {
                const clerk = window.FranchiseAuth && window.FranchiseAuth.clerk;
                if (!clerkUnsub && clerk && typeof clerk.addListener === 'function') {
                    const maybeUnsub = clerk.addListener(() => syncDeclarationAvailability());
                    if (typeof maybeUnsub === 'function') clerkUnsub = maybeUnsub;
                }
            };
            syncDeclarationAvailability();
            attachClerkListener();
            if (!FF.readClerkBinding() && window.FranchiseAuth && typeof window.FranchiseAuth.init === 'function') {
                Promise.resolve(window.FranchiseAuth.init())
                    .then(() => {
                        attachClerkListener();
                        syncDeclarationAvailability();
                    })
                    .catch(() => {
                        syncDeclarationAvailability();
                    });
            }
            if (typeof window.addEventListener === 'function') {
                window.addEventListener('focus', syncDeclarationAvailability);
                window.addEventListener('beforeunload', () => {
                    if (typeof clerkUnsub === 'function') {
                        try { clerkUnsub(); } catch (_error) {}
                        clerkUnsub = null;
                    }
                });
            }
            declarationBoxes.forEach((box) => {
                box.addEventListener('change', function () {
                    if (!lForm.dataset || isClaimModeForDecl()) return;
                    const authBox = lForm.querySelector('input[name="declare_authority"]');
                    const truthBox = lForm.querySelector('input[name="declare_truth"]');
                    if (!authBox?.checked && !truthBox?.checked) {
                        invalidateDecl('');
                        return;
                    }
                    const live = FF.readClerkBinding();
                    if (!live) {
                        invalidateDecl(declarationChangedMsg);
                        syncDeclarationAvailability();
                        return;
                    }
                    const brand = currentBrandForDecl();
                    const wording = currentWordingForDecl();
                    const existingAccount = String(lForm.dataset.declarationAccount || '');
                    const existingSession = String(lForm.dataset.declarationSession || '');
                    const existingBrand = String(lForm.dataset.declarationBrand || '');
                    const existingVersion = String(lForm.dataset.declarationVersion || '');
                    if (
                        (existingAccount || existingSession) &&
                        (
                            existingAccount !== live.userId ||
                            existingSession !== live.sessionId ||
                            existingBrand !== brand ||
                            existingVersion !== wording
                        )
                    ) {
                        invalidateDecl(declarationChangedMsg);
                        return;
                    }
                    if (!existingAccount && !existingSession) {
                        lForm.dataset.declarationAccount = live.userId;
                        lForm.dataset.declarationSession = live.sessionId;
                        lForm.dataset.declarationBrand = brand;
                        lForm.dataset.declarationVersion = wording;
                    }
                    if (box.name === 'declare_authority') {
                        lForm.dataset.declarationAuthAck = box.checked ? '1' : '';
                    } else if (box.name === 'declare_truth') {
                        lForm.dataset.declarationTruthAck = box.checked ? '1' : '';
                    }
                });
            });
            
            // AGGRESSIVE AUTO-SAVE: Multiple save triggers for maximum data protection
            
            // 1. Immediate save on input (with debouncing)
            const debouncedSaveHandler = (e) => FF.debounceAutoSave(lForm);
            lForm.addEventListener('input', debouncedSaveHandler);
            lForm.addEventListener('change', debouncedSaveHandler);
            
            // 2. Save on step navigation (before moving)
            const origNextStep = window.nextStep;
            if (typeof origNextStep === 'function') {
                window.nextStep = function (stepIndex) {
                    FF.saveFranchisorDraft(lForm); // Save before navigation
                    return origNextStep(stepIndex);
                };
            }
            
            const origPrevStep = window.prevStep;
            if (typeof origPrevStep === 'function') {
                window.prevStep = function (stepIndex) {
                    FF.saveFranchisorDraft(lForm); // Save before navigation
                    return origPrevStep(stepIndex);
                };
            }
            
            // 3. Save when user switches browser tabs or minimizes window
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'hidden') {
                    FF.saveFranchisorDraft(lForm);
                }
            });
            
            // 4. Save before page unload (refresh/close)
            window.addEventListener('beforeunload', () => {
                FF.saveFranchisorDraft(lForm);
            });
            
            // 5. Start periodic auto-save as safety net (every 5 seconds)
            FF.startPeriodicAutoSave(lForm);
            
            // 6. Save on tab switch
            const origOpenTab = window.openTab;
            if (typeof origOpenTab === 'function') {
                window.openTab = function (tabName) {
                    if (tabName === 'franchisor' || tabName === 'klaim') {
                        FF.saveFranchisorDraft(lForm);
                    }
                    return origOpenTab(tabName);
                };
            }
            
            // Form submission clears all auto-save data
            lForm.addEventListener('submit', function (e) {
                e.preventDefault();
                if (typeof window.validateStep === 'function') {
                    for (let step = 1; step <= 5; step++) {
                        if (!window.validateStep(step)) {
                            if (typeof window.goToStep === 'function') {
                                window.goToStep(step);
                            }
                            return;
                        }
                    }
                }
                FF.stopPeriodicAutoSave(); // Stop auto-save on submit
                FF.submitToCloudflare(this, 'FRANCHISOR');
            });
        }
    };
})(window);

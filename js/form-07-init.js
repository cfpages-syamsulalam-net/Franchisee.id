document.addEventListener('DOMContentLoaded', async function () {
    const FF = window.FranchiseForm = window.FranchiseForm || {};
    const urlParams = new URLSearchParams(window.location.search);
    const roleParam = normalizePublicRole(urlParams.get('role'));
    const lastTab = localStorage.getItem('active_registration_tab');
    const claimState = typeof FF.getClaimModeState === 'function' ? FF.getClaimModeState() : null;
    const hasUrlClaim = Boolean(urlParams.get('claim') || urlParams.get('claim_id'));

    // Resolve the URL claim target (or a saved claim) before any draft or step is restored.
    if (hasUrlClaim) {
        if (typeof FF.clearClaimModeState === 'function') FF.clearClaimModeState();
        if (typeof FF.fetchUnclaimedBrands === 'function') {
            // A slow list must not keep the form and the sign-in check waiting; a late answer still fills the claim.
            const lookup = Promise.resolve(FF.fetchUnclaimedBrands()).catch(() => {});
            await Promise.race([lookup, new Promise((resolve) => setTimeout(resolve, 4000))]);
        }
    } else if (claimState && claimState.active && claimState.brand && typeof FF.fillMainFranchisorForm === 'function') {
        FF.fillMainFranchisorForm(claimState.brand, { persist: false, skipScroll: true });
    }

    if (typeof FF.initClaimSearchBindings === 'function') FF.initClaimSearchBindings();
    if (typeof FF.initExistingBrandNotice === 'function') FF.initExistingBrandNotice();
    if (typeof FF.initCalculationAndCity === 'function') FF.initCalculationAndCity();
    if (typeof FF.loadCountryCodeOptions === 'function') FF.loadCountryCodeOptions();
    if (typeof FF.initFormSubmission === 'function') FF.initFormSubmission();
    if (typeof FF.initProgressiveFranchisorForm === 'function') FF.initProgressiveFranchisorForm();
    if (typeof window.bindAutoFormatting === 'function') window.bindAutoFormatting();
    initBrandOriginFields();

    // HAKI number visibility toggle
    const hakiRadios = document.querySelectorAll('input[name="haki_status"]');
    const hakiWrapper = document.getElementById('haki_number_wrapper');
    if (hakiRadios.length > 0 && hakiWrapper) {
        function syncHakiVisibility() {
            const checkedRadio = document.querySelector('input[name="haki_status"]:checked');
            if (checkedRadio && (checkedRadio.value === 'registered' || checkedRadio.value === 'process')) {
                hakiWrapper.classList.remove('d-none');
            } else {
                hakiWrapper.classList.add('d-none');
            }
        }
        FF.syncHakiVisibility = syncHakiVisibility;

        hakiRadios.forEach((radio) => {
            radio.addEventListener('change', function () {
                const firstRadio = hakiRadios[0];
                const radioWrap = firstRadio.closest('.radio-group-vertical') || firstRadio.closest('.radio-group');
                if (radioWrap) radioWrap.classList.remove('is-invalid');
                hakiRadios.forEach((r) => r.classList.remove('is-invalid'));
                if (typeof window.removeErrorMsg === 'function') {
                    window.removeErrorMsg(firstRadio);
                }

                syncHakiVisibility();
                if (this.value !== 'registered' && this.value !== 'process') {
                    // Clear value when hidden
                    const hakiInput = hakiWrapper.querySelector('input[name="haki_number"]');
                    if (hakiInput) {
                        hakiInput.value = '';
                        hakiInput.classList.remove('is-invalid', 'is-valid');
                        if (typeof window.removeErrorMsg === 'function') {
                            window.removeErrorMsg(hakiInput);
                        }
                    }
                }
            });
        });

        // Sync initial state on page load (in case draft was restored)
        syncHakiVisibility();
    }

    const savedStep = localStorage.getItem('franchise_form_step');
    if (FF.lastDraftRestored === true && savedStep && parseInt(savedStep, 10) > 1) {
        const firstStep = document.getElementById('step-1');
        if (firstStep) {
            firstStep.classList.remove('active');
            firstStep.style.display = 'none';
        }

        const parsedStep = parseInt(savedStep, 10);
        FF.state.currentStep = parsedStep;
        const targetEl = document.getElementById('step-' + parsedStep);
        if (targetEl) {
            targetEl.classList.add('active');
            targetEl.style.display = 'block';
            window.updateProgressBar(parsedStep, FF.state.totalSteps || 5);
        }
    } else if (savedStep && FF.lastDraftRestored !== true) {
        localStorage.removeItem('franchise_form_step');
    }

    const claimInput = document.getElementById('main_unclaimed_id');
    const selectedClaimId = claimInput ? String(claimInput.value || '') : '';
    if (hasUrlClaim) {
        if (!selectedClaimId) window.openTab('klaim');
    } else if (claimState && claimState.active && claimState.brand) {
        // fillMainFranchisorForm already switched to the franchisor tab.
    } else if (roleParam) {
        window.openTab(roleParam);
    } else if (lastTab) {
        window.openTab(lastTab);
    } else {
        window.openTab('franchisee');
    }

    enforceDaftarAuthAndPrefill();

    window.fetchUnclaimedBrands = FF.fetchUnclaimedBrands;
    window.fillMainFranchisorForm = FF.fillMainFranchisorForm;

    async function enforceDaftarAuthAndPrefill() {
        if (!window.FranchiseAuth || typeof window.FranchiseAuth.init !== 'function') return;
        let clerk = null;
        try {
            clerk = await window.FranchiseAuth.init();
        } catch (error) {
            showDaftarRetry('Pemeriksaan sesi login sementara gagal. Sesi Anda tetap aktif; silakan coba lagi.');
            return;
        }
        if (!clerk || !clerk.session) {
            redirectToLogin();
            return;
        }
        try {
            const user = typeof window.FranchiseAuth.syncUser === 'function'
                ? await window.FranchiseAuth.syncUser()
                : null;
            prefillKnownIdentity(clerk, user);
            await redirectCompletedProfileIfNeeded(urlParams, roleParam, claimState);
            updateDaftarHeading(true);
        } catch (error) {
            console.warn('[FranchiseForm] Auth check failed:', error && error.message ? error.message : error);
            showDaftarRetry('Akun Anda masih login, tetapi pemeriksaan data akun sementara gagal. Sesi tidak berakhir; silakan coba lagi.');
        }
    }

    function showDaftarRetry(message) {
        const existing = document.getElementById('daftar-auth-retry');
        if (existing) existing.remove();
        const panel = document.createElement('div');
        panel.id = 'daftar-auth-retry';
        panel.className = 'form-alert form-alert-danger';
        panel.setAttribute('role', 'alert');
        panel.textContent = message + ' ';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'form-btn form-btn-secondary';
        button.setAttribute('data-daftar-auth-retry', '');
        button.textContent = 'Coba lagi';
        button.addEventListener('click', function () {
            panel.remove();
            enforceDaftarAuthAndPrefill();
        });
        panel.appendChild(button);
        const anchor = document.getElementById('franchiseeForm') || document.getElementById('franchiseListingForm') || document.body;
        if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(panel, anchor);
    }

    function redirectToLogin() {
        const current = window.location.pathname + window.location.search + window.location.hash;
        const target = new URL('/login/', window.location.origin);
        target.searchParams.set('next', current || '/daftar/');
        window.location.href = target.pathname + target.search;
    }

    function prefillKnownIdentity(clerk, user) {
        const email = user?.email || clerk?.user?.primaryEmailAddress?.emailAddress || '';
        const name = user?.display_name || clerk?.user?.fullName || clerk?.user?.firstName || '';
        lockIdentityValue('#franchiseeForm input[name="email"]', email);
        lockIdentityValue('#franchiseeForm input[name="name"]', name);
        lockIdentityValue('#franchiseListingForm input[name="email_contact"]', email);
        lockIdentityValue('#franchiseListingForm input[name="pic_name"]', name);
    }

    async function redirectCompletedProfileIfNeeded(currentParams, selectedRole, activeClaimState) {
        if (currentParams.get('force') === '1' || currentParams.get('claim') || currentParams.get('claim_id')) return;
        if (currentParams.get('dev') === '1') return;
        // Explicit role, correction, continue or edit intent must reach the form instead of being redirected away.
        if (currentParams.get('role') || currentParams.get('continue') || currentParams.get('correction') || currentParams.get('edit')) return;
        if (activeClaimState && activeClaimState.active) return;
        if (!window.FranchiseAuth || typeof window.FranchiseAuth.getAuthHeaders !== 'function') return;

        const headers = await window.FranchiseAuth.getAuthHeaders({ skipPendingRoleSync: true });
        if (!headers.Authorization) return;
        const response = await fetch('/profile-data', { headers });
        if (!response.ok) return;
        const profile = await window.FranchiseFetch.readJson(response, 'Profil belum bisa dicek.');
        if (!profile.success) return;

        const franchiseeComplete = Boolean(profile.completion && profile.completion.franchisee);
        const franchisorComplete = Boolean(profile.completion && profile.completion.franchisor);
        const shouldRedirect =
            (selectedRole === 'franchisee' && franchiseeComplete) ||
            (selectedRole === 'franchisor' && franchisorComplete) ||
            (!selectedRole && (franchiseeComplete || franchisorComplete));

        if (shouldRedirect) {
            window.location.replace('/profil/');
        }
    }

    function lockIdentityValue(selector, value) {
        if (!value) return;
        const field = document.querySelector(selector);
        if (!field) return;
        field.value = value;
        field.readOnly = true;
        field.setAttribute('aria-readonly', 'true');
        field.classList.add('identity-locked-field');
        field.removeAttribute('title');
        field.setAttribute('data-fr-tooltip', 'Data ini mengikuti akun Anda. Ubah lewat halaman Profil.');
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        addIdentityLockNote(field);
    }

    function addIdentityLockNote(field) {
        const parent = field.parentElement;
        if (!parent || parent.querySelector('.identity-lock-note')) return;
        const note = document.createElement('small');
        note.className = 'identity-lock-note';
        note.textContent = 'Mengikuti akun Anda. Ubah lewat Profil.';
        parent.appendChild(note);
    }

    function updateDaftarHeading(isSignedIn) {
        if (!isSignedIn) return;
        document.querySelectorAll('.elementor-heading-title').forEach((heading) => {
            if ((heading.textContent || '').trim() === 'Daftar') {
                heading.textContent = 'Lengkapi Profil';
            }
        });
    }

    function normalizePublicRole(value) {
        return value === 'franchisee' || value === 'franchisor' ? value : '';
    }

    function initBrandOriginFields() {
        const form = document.getElementById('franchiseListingForm');
        if (!form) return;

        const originDetails = form.querySelector('[data-international-origin-details]');
        const brandCountry = form.querySelector('[data-brand-country-select]');
        const targetMarket = form.querySelector('input[name="target_market"]');
        const targetRow = form.querySelector('[data-target-market-row]');
        const countryCode = form.querySelector('select[name="country_code"]');
        if (!brandCountry || !targetMarket) return;

        function normalizeCode(value) {
            const digits = (value || '').toString().replace(/\D/g, '');
            return digits ? '+' + digits : '+62';
        }

        function isIndonesia(value) {
            return (value || '').toString().trim().toLowerCase() === 'indonesia';
        }

        function setTargetVisibility() {
            const indonesia = isIndonesia(brandCountry.value);
            if (targetRow) targetRow.hidden = indonesia;
            if (indonesia || !targetMarket.value.trim()) targetMarket.value = 'Indonesia';
        }

        function renderBrandCountryOptions() {
            const metadata = Array.isArray(FF.countryMetadata) ? FF.countryMetadata : [];
            if (!metadata.length) return;
            const previousValue = brandCountry.value || 'Indonesia';
            brandCountry.innerHTML = metadata.map((country) => {
                const name = (country.name || '').toString();
                const label = `${country.flag || ''} ${name}`.trim();
                const selected = name === previousValue ? ' selected' : '';
                return `<option value="${escapeAttr(name)}"${selected}>${escapeHtml(label)}</option>`;
            }).join('');
            if (!metadata.some((country) => country.name === previousValue)) brandCountry.value = 'Indonesia';
        }

        function syncFromContactCountry() {
            if (!countryCode) {
                setTargetVisibility();
                return;
            }

            const code = normalizeCode(countryCode.value);
            const inferredCountry = typeof FF.countryNameFromDialCode === 'function'
                ? FF.countryNameFromDialCode(code)
                : '';
            const current = (brandCountry.value || '').trim();

            if (code !== '+62' && inferredCountry && (!current || current === 'Indonesia')) {
                brandCountry.value = inferredCountry;
                if (originDetails) originDetails.open = true;
            }

            if (code === '+62' && !current) {
                brandCountry.value = 'Indonesia';
            }

            if (!targetMarket.value.trim()) targetMarket.value = 'Indonesia';
            setTargetVisibility();
        }

        brandCountry.addEventListener('change', setTargetVisibility);
        if (countryCode) countryCode.addEventListener('change', syncFromContactCountry);
        form.addEventListener('submit', () => {
            if (!brandCountry.value.trim()) brandCountry.value = 'Indonesia';
            if (!targetMarket.value.trim()) targetMarket.value = 'Indonesia';
        });

        renderBrandCountryOptions();
        setTargetVisibility();
        window.setTimeout(syncFromContactCountry, 300);
        document.addEventListener('franchise:countries-loaded', () => {
            renderBrandCountryOptions();
            syncFromContactCountry();
        });
    }

    function escapeHtml(value) {
        return (value || '').toString()
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    function escapeAttr(value) {
        return escapeHtml(value);
    }
});

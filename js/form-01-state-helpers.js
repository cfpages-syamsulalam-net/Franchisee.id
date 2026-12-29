(function (window) {
    const FF = window.FranchiseForm = window.FranchiseForm || {};
    FF.state = FF.state || {
        unclaimedBrands: [],
        searchableClaimBrands: [],
        selectedBrand: null,
        currentStep: 1,
        totalSteps: 5,
        citiesData: []
    };

    FF.constants = FF.constants || {
        CLAIM_STORAGE_KEY: 'franchise_claim_state',
        CLAIM_STORAGE_TTL_MS: 24 * 60 * 60 * 1000,
        FRANCHISOR_DRAFT_KEY: 'franchisor_form_draft',
        FRANCHISOR_DRAFT_TTL_MS: 72 * 60 * 60 * 1000,
        FRANCHISOR_DRAFT_SCHEMA_VERSION: 2,
        FRANCHISEE_DRAFT_KEY: 'franchisee_form_draft',
        FRANCHISEE_DRAFT_TTL_MS: 72 * 60 * 60 * 1000,
        FRANCHISEE_DRAFT_SCHEMA_VERSION: 1,
        COUNTRY_METADATA: [
            { name: 'Indonesia', iso2: 'ID', flag: '🇮🇩', dialCode: '+62', whatsappDigits: [9, 13] },
            { name: 'Malaysia', iso2: 'MY', flag: '🇲🇾', dialCode: '+60', whatsappDigits: [8, 10] },
            { name: 'Singapore', iso2: 'SG', flag: '🇸🇬', dialCode: '+65', whatsappDigits: [8, 8] },
            { name: 'Brunei', iso2: 'BN', flag: '🇧🇳', dialCode: '+673', whatsappDigits: [7, 7] },
            { name: 'Cambodia', iso2: 'KH', flag: '🇰🇭', dialCode: '+855', whatsappDigits: [8, 9] },
            { name: 'Timor-Leste', iso2: 'TL', flag: '🇹🇱', dialCode: '+670', whatsappDigits: [7, 8] },
            { name: 'Laos', iso2: 'LA', flag: '🇱🇦', dialCode: '+856', whatsappDigits: [10, 10] },
            { name: 'Myanmar', iso2: 'MM', flag: '🇲🇲', dialCode: '+95', whatsappDigits: [8, 10] },
            { name: 'Philippines', iso2: 'PH', flag: '🇵🇭', dialCode: '+63', whatsappDigits: [10, 10] },
            { name: 'Thailand', iso2: 'TH', flag: '🇹🇭', dialCode: '+66', whatsappDigits: [9, 9] },
            { name: 'Vietnam', iso2: 'VN', flag: '🇻🇳', dialCode: '+84', whatsappDigits: [9, 10] },
            { name: 'China', iso2: 'CN', flag: '🇨🇳', dialCode: '+86', whatsappDigits: [11, 11] },
            { name: 'Hong Kong', iso2: 'HK', flag: '🇭🇰', dialCode: '+852', whatsappDigits: [8, 8] },
            { name: 'Macau', iso2: 'MO', flag: '🇲🇴', dialCode: '+853', whatsappDigits: [8, 8] },
            { name: 'Taiwan', iso2: 'TW', flag: '🇹🇼', dialCode: '+886', whatsappDigits: [9, 9] },
            { name: 'Japan', iso2: 'JP', flag: '🇯🇵', dialCode: '+81', whatsappDigits: [10, 10] },
            { name: 'South Korea', iso2: 'KR', flag: '🇰🇷', dialCode: '+82', whatsappDigits: [10, 10] },
            { name: 'India', iso2: 'IN', flag: '🇮🇳', dialCode: '+91', whatsappDigits: [10, 10] },
            { name: 'Bangladesh', iso2: 'BD', flag: '🇧🇩', dialCode: '+880', whatsappDigits: [10, 10] },
            { name: 'Pakistan', iso2: 'PK', flag: '🇵🇰', dialCode: '+92', whatsappDigits: [10, 10] },
            { name: 'Sri Lanka', iso2: 'LK', flag: '🇱🇰', dialCode: '+94', whatsappDigits: [9, 9] },
            { name: 'Nepal', iso2: 'NP', flag: '🇳🇵', dialCode: '+977', whatsappDigits: [10, 10] },
            { name: 'United States', iso2: 'US', flag: '🇺🇸', dialCode: '+1', whatsappDigits: [10, 10] },
            { name: 'Australia', iso2: 'AU', flag: '🇦🇺', dialCode: '+61', whatsappDigits: [9, 9] }
        ]
    };
    FF.constants.DEFAULT_COUNTRY_CODES = FF.constants.COUNTRY_METADATA.map((country) => ({
        code: country.dialCode,
        label: `${country.flag} ${country.iso2} ${country.dialCode}`
    }));

    FF.countryMetadata = Array.isArray(FF.countryMetadata) && FF.countryMetadata.length
        ? FF.countryMetadata
        : FF.constants.COUNTRY_METADATA;

    FF.setCountryMetadata = function (metadata) {
        if (!Array.isArray(metadata) || metadata.length === 0) return;
        FF.countryMetadata = metadata;
        FF.constants.DEFAULT_COUNTRY_CODES = metadata.map((country) => ({
            code: country.dialCode,
            label: `${country.flag} ${country.iso2} ${country.dialCode}`
        }));
    };

    FF.countryNameFromDialCode = function (value) {
        const code = '+' + ((value || '').toString().replace(/\D/g, '') || '62');
        const country = (FF.countryMetadata || []).find((item) => item.dialCode === code);
        return country ? country.name : '';
    };

    FF.whatsappDigitRangeForDialCode = function (value) {
        const code = '+' + ((value || '').toString().replace(/\D/g, '') || '62');
        const country = (FF.countryMetadata || []).find((item) => item.dialCode === code);
        return country && Array.isArray(country.whatsappDigits) ? country.whatsappDigits : [8, 13];
    };

    const utils = FF.utils = FF.utils || {};

    utils.slugify = function (text) {
        if (!text) return '';
        return text.toString().toLowerCase()
            .replace(/\s+/g, '-')
            .replace(/[^\w\-]+/g, '')
            .replace(/\-\-+/g, '-')
            .replace(/^-+/, '')
            .replace(/-+$/, '');
    };

    utils.isUrlLike = function (text) {
        return /^(https?:\/\/|www\.)/i.test(text || '');
    };

    utils.isPhoneLike = function (text) {
        const raw = (text || '').toString();
        const digits = raw.replace(/\D/g, '');
        return digits.length >= 9 && digits.length <= 16 && (digits.length / Math.max(raw.length, 1)) > 0.6;
    };

    utils.isLegalEntityLike = function (text) {
        return /^(pt|cv|ud|pd|yayasan|koperasi|perum|tbk)\b\.?/i.test((text || '').toString().trim());
    };

    utils.isContactLabelLike = function (text) {
        const t = (text || '').toString().toLowerCase();
        if (!t) return false;
        return /\b(call|telp|telepon|whatsapp|wa|marketing|owner|admin|contact|cp|ibu|bpk)\b/i.test(t);
    };

    utils.isAddressLike = function (text) {
        const t = (text || '').toString().toLowerCase();
        if (!t) return false;
        const hasAddressToken = /\b(jl|jalan|rt|rw|kel|kec|kab|kota|blok|no|nomor|ruko|komplek|km|desa|kav|kavling)\b/i.test(t);
        if (!hasAddressToken) return false;
        const hasDigits = /\d/.test(t);
        const words = t.split(/\s+/).filter(Boolean).length;
        return hasDigits || words >= 4;
    };

    utils.isGenericCategoryLike = function (text) {
        const t = (text || '').toString().toLowerCase().trim();
        if (!t) return false;
        const generic = new Set([
            'otomotif',
            'makanan & minuman',
            'retail & minimarket',
            'jasa & layanan',
            'pendidikan',
            'kesehatan & kecantikan',
            'anak & balita',
            'lainnya',
            'bisnis jasa'
        ]);
        return generic.has(t);
    };

    utils.getCleanBrandName = function (raw) {
        return (raw || '').toString().replace(/\s+/g, ' ').trim();
    };

    FF.buildSearchableClaimBrands = function (brands) {
        const unique = new Set();
        const out = [];

        (brands || []).forEach((brand, idx) => {
            const cleanName = utils.getCleanBrandName(brand.brand_name);
            if (!cleanName) return;
            if (!/[a-z]/i.test(cleanName)) return;
            if (utils.isUrlLike(cleanName) || utils.isPhoneLike(cleanName)) return;
            if (utils.isLegalEntityLike(cleanName) || utils.isContactLabelLike(cleanName)) return;
            if (utils.isAddressLike(cleanName) || utils.isGenericCategoryLike(cleanName)) return;

            const key = String(brand.slug || brand.id || cleanName).toLowerCase();
            if (unique.has(key)) return;
            unique.add(key);

            out.push({ ...brand, __idx: idx, __displayName: cleanName });
        });

        return out;
    };

    FF.saveClaimModeState = function (brand) {
        if (!brand) return;
        const now = Date.now();
        const payload = {
            active: true,
            brand: {
                id: brand.franchise_id || brand.id || '',
                brand_name: utils.getCleanBrandName(brand.brand_name),
                category: brand.category || '',
                min_capital: brand.min_capital || ''
            },
            saved_at: new Date(now).toISOString(),
            expires_at: new Date(now + FF.constants.CLAIM_STORAGE_TTL_MS).toISOString()
        };
        localStorage.setItem(FF.constants.CLAIM_STORAGE_KEY, JSON.stringify(payload));
    };

    FF.getClaimModeState = function () {
        try {
            const raw = localStorage.getItem(FF.constants.CLAIM_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || !parsed.active || !parsed.brand || !parsed.brand.brand_name) return null;

            const now = Date.now();
            const expiresAt = Date.parse(parsed.expires_at || '');
            const savedAt = Date.parse(parsed.saved_at || '');

            if (Number.isFinite(expiresAt)) {
                if (expiresAt <= now) {
                    localStorage.removeItem(FF.constants.CLAIM_STORAGE_KEY);
                    return null;
                }
            } else if (Number.isFinite(savedAt)) {
                if ((savedAt + FF.constants.CLAIM_STORAGE_TTL_MS) <= now) {
                    localStorage.removeItem(FF.constants.CLAIM_STORAGE_KEY);
                    return null;
                }
            }

            return parsed;
        } catch (_) {
            localStorage.removeItem(FF.constants.CLAIM_STORAGE_KEY);
            return null;
        }
    };

    FF.clearClaimModeState = function () {
        localStorage.removeItem(FF.constants.CLAIM_STORAGE_KEY);
    };

    FF.saveFranchisorDraft = function (form) {
        // Once the server has the data, leaving the page must not save the draft again.
        if (!form || FF.submissionDone) return;
        try {
            const claimInput = form.querySelector('[name="unclaimed_id"]');
            const payload = {
                fields: {},
                saved_at: Date.now(),
                schema_version: FF.constants.FRANCHISOR_DRAFT_SCHEMA_VERSION,
                page_url: window.location ? `${window.location.pathname}${window.location.search}` : '',
                claim_brand_id: claimInput ? (claimInput.value || '').toString() : ''
            };
            const fd = new FormData(form);

            for (const [key, value] of fd.entries()) {
                if (key === 'unclaimed_id') continue;
                if (key === 'declare_authority' || key === 'declare_truth' || key === 'wording_version') continue;
                const text = (value || '').toString();
                if (payload.fields[key] === undefined) {
                    payload.fields[key] = text;
                } else if (Array.isArray(payload.fields[key])) {
                    payload.fields[key].push(text);
                } else {
                    payload.fields[key] = [payload.fields[key], text];
                }
            }

            localStorage.setItem(FF.constants.FRANCHISOR_DRAFT_KEY, JSON.stringify(payload));
            
            // Visual feedback: subtle indicator that data is saved
            const indicator = document.getElementById('autosave-indicator');
            if (indicator) {
                indicator.classList.add('saving');
                setTimeout(() => indicator.classList.remove('saving'), 800);
            }
        } catch (err) {
            console.warn('[AutoSave] Failed to save draft:', err);
        }
    };

    FF.getFranchisorDraft = function () {
        try {
            const raw = localStorage.getItem(FF.constants.FRANCHISOR_DRAFT_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || !parsed.fields) return null;
            const savedAt = Number(parsed.saved_at || 0);
            if (!savedAt || (savedAt + FF.constants.FRANCHISOR_DRAFT_TTL_MS) < Date.now()) {
                localStorage.removeItem(FF.constants.FRANCHISOR_DRAFT_KEY);
                return null;
            }
            return parsed;
        } catch (_) {
            localStorage.removeItem(FF.constants.FRANCHISOR_DRAFT_KEY);
            return null;
        }
    };

    FF.clearFranchisorDraft = function () {
        localStorage.removeItem(FF.constants.FRANCHISOR_DRAFT_KEY);
    };

    FF.resetDeclarations = function (form) {
        if (!form) return;
        form.querySelectorAll('input[name="declare_authority"], input[name="declare_truth"]').forEach((box) => {
            box.checked = false;
            box.classList.remove('is-invalid', 'is-valid');
            if (typeof window.removeErrorMsg === 'function') window.removeErrorMsg(box);
        });
        if (form.dataset) {
            const nextEpoch = (Number(form.dataset.declarationEpoch || 0) || 0) + 1;
            form.dataset.declarationEpoch = String(nextEpoch);
            form.dataset.declarationAccount = '';
            form.dataset.declarationSession = '';
            form.dataset.declarationBrand = '';
            form.dataset.declarationVersion = '';
            form.dataset.declarationAuthAck = '';
            form.dataset.declarationTruthAck = '';
            form.dataset.declarationPending = '';
        }
    };

    FF.restoreFranchisorDraft = function (form) {
        if (!form) return false;
        const draft = FF.getFranchisorDraft();
        if (!draft || !draft.fields) return false;
        const claimInput = form.querySelector('[name="unclaimed_id"]');
        const currentClaimBrandId = claimInput ? (claimInput.value || '').toString() : '';
        if (currentClaimBrandId) {
            if (draft.claim_brand_id !== currentClaimBrandId) return false;
        } else if (draft.claim_brand_id) {
            return false;
        }

        if (typeof FF.resetDeclarations === 'function') FF.resetDeclarations(form);

        Object.entries(draft.fields).forEach(([name, val]) => {
            if (name === 'declare_authority' || name === 'declare_truth' || name === 'wording_version') return;
            // The claimed brand comes from the link or the list, never from an older draft.
            if (currentClaimBrandId && (name === 'brand_name' || name === 'unclaimed_id')) return;
            const nodes = form.querySelectorAll(`[name="${name}"]`);
            if (!nodes.length) return;

            const values = Array.isArray(val) ? val.map(v => (v || '').toString()) : [(val || '').toString()];

            nodes.forEach((node) => {
                const type = (node.type || '').toLowerCase();
                if (type === 'checkbox' || type === 'radio') {
                    node.checked = values.includes((node.value || '').toString());
                } else if (node.tagName === 'SELECT' || node.tagName === 'TEXTAREA' || type === 'hidden' || type === 'text' || type === 'number' || type === 'email' || type === 'url' || type === 'tel') {
                    node.value = values[0] || '';
                }
            });
        });

        if (typeof FF.syncHakiVisibility === 'function') {
            FF.syncHakiVisibility();
        } else {
            const hakiWrapper = document.getElementById('haki_number_wrapper');
            const checkedHaki = form.querySelector('input[name="haki_status"]:checked');
            if (hakiWrapper && checkedHaki) {
                if (checkedHaki.value === 'registered' || checkedHaki.value === 'process') {
                    hakiWrapper.classList.remove('d-none');
                } else {
                    hakiWrapper.classList.add('d-none');
                }
            }
        }
        return true;
    };
    FF.saveFranchiseeDraft = function (form) {
        if (!form || FF.submissionDone) return;
        try {
            const payload = {
                fields: {},
                saved_at: Date.now(),
                schema_version: FF.constants.FRANCHISEE_DRAFT_SCHEMA_VERSION,
                page_url: window.location ? (window.location.pathname + window.location.search) : ""
            };
            const fd = new FormData(form);

            for (const [key, value] of fd.entries()) {
                const text = (value || "").toString();
                if (payload.fields[key] === undefined) {
                    payload.fields[key] = text;
                } else if (Array.isArray(payload.fields[key])) {
                    payload.fields[key].push(text);
                } else {
                    payload.fields[key] = [payload.fields[key], text];
                }
            }

            localStorage.setItem(FF.constants.FRANCHISEE_DRAFT_KEY, JSON.stringify(payload));
        } catch (err) {
            console.warn("[AutoSave] Failed to save franchisee draft:", err);
        }
    };

    FF.getFranchiseeDraft = function () {
        try {
            const raw = localStorage.getItem(FF.constants.FRANCHISEE_DRAFT_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== "object" || !parsed.fields) return null;
            const savedAt = Number(parsed.saved_at || 0);
            if (!savedAt || (savedAt + FF.constants.FRANCHISEE_DRAFT_TTL_MS) < Date.now()) {
                localStorage.removeItem(FF.constants.FRANCHISEE_DRAFT_KEY);
                return null;
            }
            return parsed;
        } catch (_) {
            localStorage.removeItem(FF.constants.FRANCHISEE_DRAFT_KEY);
            return null;
        }
    };

    FF.clearFranchiseeDraft = function () {
        localStorage.removeItem(FF.constants.FRANCHISEE_DRAFT_KEY);
    };

    FF.restoreFranchiseeDraft = function (form) {
        if (!form) return;
        const draft = FF.getFranchiseeDraft();
        if (!draft || !draft.fields) return;

        Object.entries(draft.fields).forEach(([name, val]) => {
            const nodes = form.querySelectorAll(`[name="${name}"]`);
            if (!nodes.length) return;

            const values = Array.isArray(val) ? val.map(v => (v || "").toString()) : [(val || "").toString()];

            nodes.forEach((node) => {
                const type = (node.type || "").toLowerCase();
                if (type === "checkbox" || type === "radio") {
                    node.checked = values.includes((node.value || "").toString());
                } else if (node.tagName === "SELECT" || node.tagName === "TEXTAREA" || type === "hidden" || type === "text" || type === "number" || type === "email" || type === "url" || type === "tel") {
                    node.value = values[0] || "";
                }
            });
        });
    };
})(window);

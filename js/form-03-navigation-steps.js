(function (window) {
    const FF = window.FranchiseForm = window.FranchiseForm || {};
    const S = FF.state;

    window.openTab = function (tabName) {
        document.querySelectorAll('.tab-content').forEach((content) => {
            content.style.display = 'none';
            content.classList.remove('active');
        });
        document.querySelectorAll('.tab-btn').forEach((btn) => {
            btn.classList.remove('active');
        });

        const selectedContent = document.getElementById('tab-' + tabName);
        if (selectedContent) {
            selectedContent.style.display = 'block';
            setTimeout(() => selectedContent.classList.add('active'), 10);
            localStorage.setItem('active_registration_tab', tabName);

            setTimeout(() => {
                const inputs = selectedContent.querySelectorAll('input, select, textarea');
                inputs.forEach((input) => {
                    if ((input.value || '').trim() !== '' && typeof window.validateSpecificField === 'function') {
                        window.validateSpecificField(input);
                    }
                });
            }, 100);
        }

        const activeBtn = document.querySelector(`button[onclick="openTab('${tabName}')"]`);
        if (activeBtn) activeBtn.classList.add('active');
        updateRegistrationTabIndicator(activeBtn, tabName);

        if (tabName === 'klaim' && S.unclaimedBrands.length === 0 && typeof FF.fetchUnclaimedBrands === 'function') {
            FF.fetchUnclaimedBrands();
        }
    };

    function updateRegistrationTabIndicator(activeBtn, tabName) {
        const tabs = document.querySelector('.registration-tabs');
        if (!tabs) return;
        tabs.setAttribute('data-active-tab', tabName || '');
        const button = activeBtn || tabs.querySelector('.tab-btn.active');
        if (!button) return;
        requestAnimationFrame(() => {
            tabs.style.setProperty('--tab-indicator-left', button.offsetLeft + 'px');
            tabs.style.setProperty('--tab-indicator-width', button.offsetWidth + 'px');
        });
    }

    window.nextStep = function (stepIndex) {
        console.log('[Navigation] nextStep called with stepIndex:', stepIndex);
        console.log('[Navigation] Current state.currentStep:', S.currentStep);
        
        if (!window.validateStep(stepIndex)) {
            console.warn('[Navigation] Validation failed, not proceeding to next step');
            return;
        }
        
        const currentEl = document.getElementById('step-' + stepIndex);
        if (currentEl) {
            currentEl.classList.remove('active');
            currentEl.style.display = 'none';
        }

        S.currentStep = stepIndex + 1;
        console.log('[Navigation] Moving to step', S.currentStep);
        
        const nextEl = document.getElementById('step-' + S.currentStep);
        if (nextEl) {
            nextEl.classList.add('active');
            nextEl.style.display = 'block';
            console.log('[Navigation] Step', S.currentStep, 'is now visible');
        } else {
            console.error('[Navigation] Step', S.currentStep, 'element not found!');
        }

        window.updateProgressBar(S.currentStep, S.totalSteps);
        localStorage.setItem('franchise_form_step', String(S.currentStep));
        setTimeout(window.scrollToTopForm, 100);
    };

    window.prevStep = function (stepIndex) {
        const currentEl = document.getElementById('step-' + stepIndex);
        if (currentEl) {
            currentEl.classList.remove('active');
            currentEl.style.display = 'none';
        }

        S.currentStep = stepIndex - 1;
        const prevEl = document.getElementById('step-' + S.currentStep);
        if (prevEl) {
            prevEl.classList.add('active');
            prevEl.style.display = 'block';
        }

        window.updateProgressBar(S.currentStep, S.totalSteps);
        localStorage.setItem('franchise_form_step', String(S.currentStep));
        setTimeout(window.scrollToTopForm, 100);
    };

        window.goToStep = function (targetStep) {
        if (targetStep < 1 || targetStep > (S.totalSteps || 5)) return;
        const currentStep = S.currentStep || 1;
        if (currentStep === targetStep) return;

        const currentEl = document.getElementById("step-" + currentStep);
        if (currentEl) {
            currentEl.classList.remove("active");
            currentEl.style.display = "none";
        }

        S.currentStep = targetStep;
        const targetEl = document.getElementById("step-" + targetStep);
        if (targetEl) {
            targetEl.classList.add("active");
            targetEl.style.display = "block";
        }

        window.updateProgressBar(targetStep, S.totalSteps || 5);
        localStorage.setItem("franchise_form_step", String(targetStep));
        setTimeout(window.scrollToTopForm, 100);
    };
    window.validateStep = function (stepIndex) {
        const urlParams = new URLSearchParams(window.location.search);
        if (urlParams.get('mode') === 'preview' || urlParams.has('admin')) return true;

        const currentStepDiv = document.getElementById('step-' + stepIndex);
        if (!currentStepDiv) {
            console.error('[Navigation] Step', stepIndex, 'not found!');
            return true;
        }

        let isValid = true;
        let firstInvalidField = null;

        // 1. Validate required radio button groups (e.g. haki_status)
        // Only one button of a group carries `required`; any button of the group satisfies it.
        const radioGroups = {};
        currentStepDiv.querySelectorAll('input[type="radio"][required]').forEach((radio) => {
            radioGroups[radio.name] = Array.from(currentStepDiv.querySelectorAll(`input[type="radio"][name="${radio.name}"]`));
        });

        Object.keys(radioGroups).forEach((groupName) => {
            const radios = radioGroups[groupName];
            const isChecked = radios.some((r) => r.checked);
            const firstRadio = radios[0];
            const radioWrapper = firstRadio.closest('.radio-group-vertical') || firstRadio.closest('.radio-group');

            if (!isChecked) {
                isValid = false;
                if (radioWrapper) radioWrapper.classList.add('is-invalid');
                radios.forEach((r) => r.classList.add('is-invalid'));
                if (typeof window.showErrorMsg === 'function') {
                    const msg = groupName === 'haki_status' ? 'Pilih salah satu status HAKI.' : 'Pilih salah satu opsi.';
                    window.showErrorMsg(firstRadio, msg);
                }
                if (!firstInvalidField) {
                    firstInvalidField = firstRadio;
                }
            } else {
                if (radioWrapper) radioWrapper.classList.remove('is-invalid');
                radios.forEach((r) => r.classList.remove('is-invalid'));
                if (typeof window.removeErrorMsg === 'function') {
                    window.removeErrorMsg(firstRadio);
                }
            }
        });

        // 2. Validate non-radio required fields
        const requiredInputs = currentStepDiv.querySelectorAll('input:not([type="radio"])[required], select[required], textarea[required]');
        requiredInputs.forEach((input) => {
            if (input.offsetParent === null) return;

            if (typeof window.validateSpecificField === 'function') {
                const fieldValid = window.validateSpecificField(input);
                if (!fieldValid) {
                    isValid = false;
                    if (!firstInvalidField) {
                        firstInvalidField = input;
                    }
                }
            } else {
                if (!input.checkValidity()) {
                    isValid = false;
                    input.classList.add('is-invalid');
                    if (typeof window.showErrorMsg === 'function') {
                        window.showErrorMsg(input, 'Wajib diisi.');
                    }
                    if (!firstInvalidField) {
                        firstInvalidField = input;
                    }
                } else {
                    input.classList.remove('is-invalid');
                }
            }
        });

        // 3. Validate filled optional fields that have formatting rules (e.g. haki_number, nib_number)
        const optionalInputs = currentStepDiv.querySelectorAll('input:not([type="radio"]):not([required]), select:not([required]), textarea:not([required])');
        optionalInputs.forEach((input) => {
            if (input.offsetParent === null) return;
            if ((input.value || '').trim() !== '') {
                if (typeof window.validateSpecificField === 'function') {
                    const fieldValid = window.validateSpecificField(input);
                    if (!fieldValid) {
                        isValid = false;
                        if (!firstInvalidField) {
                            firstInvalidField = input;
                        }
                    }
                }
            }
        });

        if (!isValid) {
            console.warn('[Navigation] Validation failed for step', stepIndex);
            if (firstInvalidField) {
                try {
                    firstInvalidField.focus();
                } catch (e) {}
                firstInvalidField.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
            return false;
        }

        console.log('[Navigation] Step', stepIndex, 'validation passed!');

        if (isValid && stepIndex === 2) {
            const elCapex = document.getElementById('fee_capex');
            const elConstruct = document.getElementById('fee_construction');
            const elMinCapital = currentStepDiv.querySelector('input[name="min_capital"]');
            const elTotal = document.getElementById('total_investment_value');
            const valMinCapital = window.cleanNumber(elMinCapital ? elMinCapital.value : '');
            const valTotal = window.cleanNumber(elTotal ? elTotal.value : '');
            const valCapex = window.cleanNumber(elCapex ? elCapex.value : '');
            const valConstruct = window.cleanNumber(elConstruct ? elConstruct.value : '');

            if (valMinCapital === 0 && valTotal === 0 && valCapex === 0 && valConstruct === 0) {
                const confirmZero = confirm('⚠️ Modal Awal Rp 0? Pastikan benar.');
                if (!confirmZero) {
                    if (elMinCapital) elMinCapital.focus();
                    return false;
                }
            }
        }

        return isValid;
    };
})(window);

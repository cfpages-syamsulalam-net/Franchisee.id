(function (window) {
    const FF = window.FranchiseForm = window.FranchiseForm || {};

    // Franchisee form state (separate from franchisor)
    const franchiseeState = {
        currentStep: 1,
        totalSteps: 2
    };

    // Navigate to next step in franchisee form
    window.franchiseeNextStep = function (stepIndex) {
        // Validate the CURRENT step (stepIndex - 1) before proceeding to stepIndex
        const currentStepToValidate = stepIndex - 1;
        
        console.log('[Franchisee Steps] Validating step', currentStepToValidate, 'before moving to step', stepIndex);
        
        if (!window.validateFranchiseeStep(currentStepToValidate)) {
            console.warn('[Franchisee Steps] Validation failed for step', currentStepToValidate);
            return;
        }

        // Hide current step
        const currentEl = document.getElementById('franchisee-step-' + currentStepToValidate);
        if (currentEl) {
            currentEl.classList.remove('active');
            currentEl.style.display = 'none';
        }

        // Show next step
        franchiseeState.currentStep = stepIndex;
        const nextEl = document.getElementById('franchisee-step-' + franchiseeState.currentStep);
        if (nextEl) {
            nextEl.classList.add('active');
            nextEl.style.display = 'block';
            console.log('[Franchisee Steps] Step', franchiseeState.currentStep, 'now visible');
        } else {
            console.error('[Franchisee Steps] Could not find element: franchisee-step-' + franchiseeState.currentStep);
        }

        // Update progress bar
        updateFranchiseeProgressBar();
        
        // Save step to localStorage for restoration
        localStorage.setItem('franchisee_form_step', String(franchiseeState.currentStep));
        
        // Scroll to top
        setTimeout(() => {
            if (typeof window.scrollToTopForm === 'function') {
                window.scrollToTopForm();
            }
        }, 100);
    };

    // Navigate to previous step in franchisee form
    window.franchiseePrevStep = function (stepIndex) {
        // stepIndex is the current step you're on, going back to stepIndex - 1
        const targetStep = stepIndex - 1;
        if (targetStep < 1) return;
        
        console.log('[Franchisee Steps] Going back from step', stepIndex, 'to step', targetStep);

        // Hide current step
        const currentEl = document.getElementById('franchisee-step-' + stepIndex);
        if (currentEl) {
            currentEl.classList.remove('active');
            currentEl.style.display = 'none';
        }

        // Show previous step
        franchiseeState.currentStep = targetStep;
        const prevEl = document.getElementById('franchisee-step-' + franchiseeState.currentStep);
        if (prevEl) {
            prevEl.classList.add('active');
            prevEl.style.display = 'block';
            console.log('[Franchisee Steps] Step', franchiseeState.currentStep, 'now visible');
        }

        // Update progress bar
        updateFranchiseeProgressBar();
        
        // Save step to localStorage
        localStorage.setItem('franchisee_form_step', String(franchiseeState.currentStep));
        
        // Scroll to top
        setTimeout(() => {
            if (typeof window.scrollToTopForm === 'function') {
                window.scrollToTopForm();
            }
        }, 100);
    };

    // Validate franchisee form step
    window.validateFranchiseeStep = function (stepIndex) {
        const urlParams = new URLSearchParams(window.location.search);
        if (urlParams.get('mode') === 'preview' || urlParams.has('admin')) return true;

        const currentStepDiv = document.getElementById('franchisee-step-' + stepIndex);
        if (!currentStepDiv) return true;

        let isValid = true;
        let firstInvalidField = null;

        // 1. Validate required radio button groups (if any)
        const radioGroups = {};
        currentStepDiv.querySelectorAll('input[type="radio"][required]').forEach((radio) => {
            radioGroups[radio.name] = radioGroups[radio.name] || [];
            radioGroups[radio.name].push(radio);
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
                    window.showErrorMsg(firstRadio, 'Pilih salah satu opsi.');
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

        // 3. Validate filled optional fields that have formatting rules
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

        // Focus on first invalid field and scroll to it
        if (!isValid && firstInvalidField) {
            try {
                firstInvalidField.focus();
            } catch (e) {}
            firstInvalidField.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }

        return isValid;
    };

    // Update progress bar for franchisee form
    function updateFranchiseeProgressBar () {
        const progressBar = document.getElementById('franchisee_progress_bar');
        if (progressBar) {
            const percent = (franchiseeState.currentStep / franchiseeState.totalSteps) * 100;
            progressBar.style.width = percent + '%';
        }

        // Update step indicators
        document.querySelectorAll('#tab-franchisee .step-item').forEach((item) => {
            const step = parseInt(item.getAttribute('data-step'), 10);
            item.classList.remove('active', 'completed');
            
            if (step === franchiseeState.currentStep) {
                item.classList.add('active');
            } else if (step < franchiseeState.currentStep) {
                item.classList.add('completed');
            }
        });
    }

    // Restore saved step on page load
    function restoreFranchiseeStep () {
        const fForm = document.getElementById('franchiseeForm');
        if (fForm && typeof FF.restoreFranchiseeDraft === 'function') {
            FF.restoreFranchiseeDraft(fForm);
        }

        const savedStep = localStorage.getItem('franchisee_form_step');
        if (savedStep && parseInt(savedStep, 10) > 1) {
            const stepNum = parseInt(savedStep, 10);
            
            // Check if Step 1 has required data; if empty, do not jump to step 2!
            const step1 = document.getElementById('franchisee-step-1');
            const cityInput = fForm ? fForm.querySelector('input[name="city_origin"]') : null;
            const waInput = fForm ? fForm.querySelector('input[name="whatsapp"]') : null;
            const hasStep1Data = Boolean(cityInput && cityInput.value && waInput && waInput.value);

            if (!hasStep1Data) {
                localStorage.removeItem('franchisee_form_step');
                franchiseeState.currentStep = 1;
                return;
            }

            // Hide step 1
            if (step1) {
                step1.classList.remove('active');
                step1.style.display = 'none';
            }

            // Show saved step
            franchiseeState.currentStep = stepNum;
            const stepEl = document.getElementById('franchisee-step-' + stepNum);
            if (stepEl) {
                stepEl.classList.add('active');
                stepEl.style.display = 'block';
            }

            updateFranchiseeProgressBar();
        }
    }

    // Initialize on DOM ready
    document.addEventListener('DOMContentLoaded', function () {
        restoreFranchiseeStep();
    });
})(window);
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

class MockElement {
  tag: string;
  id: string = '';
  name: string = '';
  type: string = '';
  value: string = '';
  checked: boolean = false;
  className: string = '';
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: MockElement[] = [];
  parentNode: MockElement | null = null;
  classList = {
    add: (cls: string) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      set.add(cls);
      this.className = Array.from(set).join(' ');
    },
    remove: (cls: string) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      set.delete(cls);
      this.className = Array.from(set).join(' ');
    },
    contains: (cls: string) => this.className.split(/\s+/).includes(cls)
  };

  constructor(tag: string, id: string = '') {
    this.tag = tag;
    this.id = id;
  }

  get offsetParent(): MockElement | null {
    if (this.style.display === 'none') return null;
    return this.parentNode ? this : null;
  }

  hasAttribute(attr: string): boolean {
    return attr in this.attributes;
  }

  setAttribute(attr: string, val: string) {
    this.attributes[attr] = val;
  }

  appendChild(child: MockElement) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(newChild: MockElement, refChild: MockElement) {
    if (refChild.parentNode !== this) {
      throw new Error("refChild parent is not this element");
    }
    const idx = this.children.indexOf(refChild);
    this.children.splice(idx, 0, newChild);
    newChild.parentNode = this;
    return newChild;
  }

  insertAdjacentElement(position: string, element: MockElement) {
    if (position === 'afterend') {
      if (!this.parentNode) throw new Error("No parent node for afterend");
      const idx = this.parentNode.children.indexOf(this);
      this.parentNode.children.splice(idx + 1, 0, element);
      element.parentNode = this.parentNode;
      return element;
    }
    throw new Error('Unsupported position ' + position);
  }

  closest(selector: string): MockElement | null {
    let curr: MockElement | null = this;
    while (curr) {
      if (selector.startsWith('.') && curr.classList.contains(selector.slice(1))) return curr;
      if (selector.startsWith('#') && curr.id === selector.slice(1)) return curr;
      if (curr.tag.toLowerCase() === selector.toLowerCase()) return curr;
      curr = curr.parentNode;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const walk = (node: MockElement) => {
      for (const child of node.children) {
        if (matches(child, selector)) {
          results.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector: string): MockElement | null {
    const list = this.querySelectorAll(selector);
    return list.length > 0 ? list[0] : null;
  }

  checkValidity(): boolean {
    if (this.hasAttribute('required')) {
      if (this.type === 'radio') {
        const root = this.closest('form') || this.parentNode || this;
        const radios = root.querySelectorAll(`input[type="radio"][name="${this.name}"]`);
        return radios.some(r => r.checked);
      }
      return (this.value || '').trim() !== '';
    }
    return true;
  }

  reportValidity(): boolean {
    return this.checkValidity();
  }

  focus() {}
  scrollIntoView() {}

  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
  }
}

function matches(el: MockElement, sel: string): boolean {
  if (sel === 'input[required], select[required], textarea[required]') {
    return (el.tag === 'input' || el.tag === 'select' || el.tag === 'textarea') && el.hasAttribute('required');
  }
  if (sel === 'input[type="radio"][required]') {
    return el.tag === 'input' && el.type === 'radio' && el.hasAttribute('required');
  }
  if (sel === 'input:not([type="radio"])[required], select[required], textarea[required]') {
    return (el.tag === 'input' && el.type !== 'radio' && el.hasAttribute('required')) ||
           (el.tag === 'select' && el.hasAttribute('required')) ||
           (el.tag === 'textarea' && el.hasAttribute('required'));
  }
  if (sel === 'input:not([type="radio"]):not([required]), select:not([required]), textarea:not([required])') {
    return ((el.tag === 'input' && el.type !== 'radio') || el.tag === 'select' || el.tag === 'textarea') && !el.hasAttribute('required');
  }
  if (sel.startsWith('input[type="radio"][name="')) {
    const name = sel.match(/name="([^"]+)"/)?.[1];
    return el.tag === 'input' && el.type === 'radio' && el.name === name;
  }
  if (sel.startsWith('.')) {
    return el.classList.contains(sel.slice(1));
  }
  return false;
}

// Build form mock
const form = new MockElement('form', 'franchiseListingForm');
const step1 = new MockElement('div', 'step-1');
step1.classList.add('step-content', 'form-step', 'active');
step1.style.display = 'block';

// Add brand_name
const brandCol = new MockElement('div');
brandCol.classList.add('input-col');
const brandInput = new MockElement('input', 'franchisor-brand-name');
brandInput.name = 'brand_name';
brandInput.setAttribute('required', 'true');
brandCol.appendChild(brandInput);
step1.appendChild(brandCol);

// Add company_name
const companyCol = new MockElement('div');
companyCol.classList.add('input-col');
const companyInput = new MockElement('input');
companyInput.name = 'company_name';
companyInput.setAttribute('required', 'true');
companyCol.appendChild(companyInput);
step1.appendChild(companyCol);

// Add category
const catCol = new MockElement('div');
catCol.classList.add('input-col');
const catSelect = new MockElement('select');
catSelect.name = 'category';
catSelect.setAttribute('required', 'true');
catCol.appendChild(catSelect);
step1.appendChild(catCol);

// Add year_established
const yearCol = new MockElement('div');
yearCol.classList.add('input-col');
const yearInput = new MockElement('input');
yearInput.name = 'year_established';
yearInput.type = 'number';
yearInput.setAttribute('required', 'true');
yearCol.appendChild(yearInput);
step1.appendChild(yearCol);

// Add haki_status radio group with haki_number wrapper
const hakiCol = new MockElement('div');
hakiCol.classList.add('input-col');
const radioGroup = new MockElement('div');
radioGroup.classList.add('radio-group-vertical');

const radio1 = new MockElement('input');
radio1.type = 'radio';
radio1.name = 'haki_status';
radio1.value = 'registered';
radio1.setAttribute('required', 'true');
radioGroup.appendChild(radio1);

const radio2 = new MockElement('input');
radio2.type = 'radio';
radio2.name = 'haki_status';
radio2.value = 'process';
radioGroup.appendChild(radio2);

const radio3 = new MockElement('input');
radio3.type = 'radio';
radio3.name = 'haki_status';
radio3.value = 'none';
radioGroup.appendChild(radio3);

hakiCol.appendChild(radioGroup);

const hakiNumberWrap = new MockElement('div', 'haki_number_wrapper');
hakiNumberWrap.classList.add('mt-2', 'd-none');
const helperSmall = new MockElement('small');
helperSmall.classList.add('helper-text-bottom');
hakiNumberWrap.appendChild(helperSmall);
hakiCol.appendChild(hakiNumberWrap);

step1.appendChild(hakiCol);

// Step 2
const step2 = new MockElement('div', 'step-2');
step2.classList.add('step-content', 'form-step');
step2.style.display = 'none';

form.appendChild(step1);
form.appendChild(step2);

const allElements: Record<string, MockElement> = {
  'step-1': step1,
  'step-2': step2,
  'franchiseListingForm': form,
  'franchisor-brand-name': brandInput,
  'haki_number_wrapper': hakiNumberWrap
};

const domDoc = {
  getElementById: (id: string) => allElements[id] || null,
  querySelector: (sel: string) => form.querySelector(sel),
  querySelectorAll: (sel: string) => form.querySelectorAll(sel),
  createElement: (tag: string) => new MockElement(tag)
};

const domWindow: Record<string, unknown> = {
  document: domDoc,
  location: { search: '' },
  localStorage: {
    data: {} as Record<string, string>,
    getItem(k: string) { return this.data[k] || null; },
    setItem(k: string, v: string) { this.data[k] = v; }
  },
  FranchiseForm: {
    state: { currentStep: 1, totalSteps: 5 }
  },
  updateProgressBar: () => {},
  scrollToTopForm: () => {},
  console: console,
  URLSearchParams: URLSearchParams,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout
};
domWindow.window = domWindow;

// Load form-utils.js and form-03-navigation-steps.js in context
runInNewContext(readFileSync('js/form-utils.js', 'utf8'), domWindow);
runInNewContext(readFileSync('js/form-03-navigation-steps.js', 'utf8'), domWindow);

const validateStep = domWindow.validateStep as (step: number) => boolean;
const nextStep = domWindow.nextStep as (step: number) => void;
const prevStep = domWindow.prevStep as (step: number) => void;

// TEST 1: Validation fails when brand_name is entered as "ayam goreng bawang putih pak d" but other fields are empty
brandInput.value = 'ayam goreng bawang putih pak d';
assert.equal(validateStep(1), false, 'Step 1 should fail validation when required fields are missing');

// Verify error message is rendered in DOM for missing fields
const errors = form.querySelectorAll('.validation-error-msg');
assert(errors.length > 0, 'Error messages should be rendered in the DOM');
console.log('Test 1 passed: Validation caught missing fields and rendered error messages');

// TEST 2: Radio group displays error message safely without DOMException
const hakiError = hakiCol.querySelector('.validation-error-msg');
assert(hakiError !== null, 'HAKI radio group must render an error message');
assert.equal(hakiError?.name || '', '');
console.log('Test 2 passed: Radio group error safely rendered without DOMException');

// TEST 3: Validation passes when all required fields are filled
companyInput.value = 'PT. Ayam Goreng Pak D';
catSelect.value = 'Makanan & Minuman';
yearInput.value = '2020';
radio1.checked = true;

assert.equal(validateStep(1), true, 'Step 1 should pass validation when all fields are valid');
console.log('Test 3 passed: Validation succeeds when valid');

// TEST 4: nextStep(1) hides step 1 and displays step 2
nextStep(1);
assert.equal(step1.style.display, 'none', 'step-1 must have display: none after nextStep');
assert.equal(step1.classList.contains('active'), false, 'step-1 must not have active class');
assert.equal(step2.style.display, 'block', 'step-2 must have display: block after nextStep');
assert.equal(step2.classList.contains('active'), true, 'step-2 must have active class');
assert.equal((domWindow.FranchiseForm as { state: { currentStep: number } }).state.currentStep, 2);
console.log('Test 4 passed: nextStep smoothly toggles step-1 hide and step-2 display');

// TEST 5: prevStep(2) hides step 2 and displays step 1
prevStep(2);
assert.equal(step2.style.display, 'none', 'step-2 must have display: none after prevStep');
assert.equal(step2.classList.contains('active'), false, 'step-2 must not have active class');
assert.equal(step1.style.display, 'block', 'step-1 must have display: block after prevStep');
assert.equal(step1.classList.contains('active'), true, 'step-1 must have active class');
assert.equal((domWindow.FranchiseForm as { state: { currentStep: number } }).state.currentStep, 1);
console.log('Test 5 passed: prevStep smoothly toggles step-2 hide and step-1 display');

console.log('ALL STEP NAVIGATION AND VALIDATION TESTS PASSED!');

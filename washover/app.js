'use strict';

const form = document.getElementById('washover-form');
const visitFields = document.getElementById('visit-fields');
const visitDate = document.getElementById('visit-date');
const submitButton = document.getElementById('submit-inquiry');
const successPanel = document.getElementById('success-panel');
const summary = document.getElementById('request-summary');
const packageField = document.getElementById('package');
const intent = () => form.querySelector('input[name="intent"]:checked').value;

function syncIntent() {
  const visit = intent() === 'visit';
  visitFields.hidden = !visit;
  visitDate.required = visit;
  submitButton.textContent = visit ? 'Request a washover visit' : 'Request a washover estimate';
  clearError('visit-date');
}

function clearError(id) {
  const field = document.getElementById(id);
  const error = document.getElementById(id + '-error');
  field.removeAttribute('aria-invalid');
  field.removeAttribute('aria-describedby');
  if (error) {error.textContent = ''; error.hidden = true;}
}

function setError(id, text) {
  const field = document.getElementById(id);
  const error = document.getElementById(id + '-error');
  field.setAttribute('aria-invalid', 'true');
  if (error) {
    field.setAttribute('aria-describedby', error.id);
    error.textContent = text;
    error.hidden = false;
  }
}

form.querySelectorAll('[name="intent"]').forEach(input => input.addEventListener('change', syncIntent));
['branch', 'vehicle', 'name', 'phone', 'visit-date'].forEach(id => {
  document.getElementById(id).addEventListener('input', () => clearError(id));
});

document.querySelectorAll('[data-package]').forEach(button => button.addEventListener('click', () => {
  packageField.value = button.dataset.package;
  form.hidden = false;
  successPanel.hidden = true;
  document.getElementById('inquiry').scrollIntoView({behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
}));

const angleNames = {front:'front',side:'side',rear:'rear'};
document.querySelectorAll('[data-angle]').forEach(button => button.addEventListener('click', () => {
  const angle = angleNames[button.dataset.angle];
  if (!angle) return;
  document.querySelectorAll('[data-angle]').forEach(other => other.setAttribute('aria-pressed', String(other === button)));
  const before = document.getElementById('before-photo');
  const after = document.getElementById('after-photo');
  before.src = '/washover/media/before-' + angle + '.jpg';
  after.src = '/washover/media/after-' + angle + '.jpg';
  before.alt = 'Before washover: original paint condition, ' + angle + ' view of the Mitsubishi Adventure';
  after.alt = 'After washover: finished red paint, ' + angle + ' view of the same Mitsubishi Adventure';
}));

const videoArea = document.getElementById('video-area');
const video = document.getElementById('project-video');
const reviews = {
  adventure: {src:'/washover/media/project.mp4', poster:'/washover/media/after-front.jpg', title:'Mitsubishi Adventure · Customer feedback'},
  'completed-washover': {src:'/washover/media/client-review-washover.mp4', poster:'/washover/media/client-review-washover.jpg', title:'Washover done · Personal customer review'}
};
let reviewOpener = document.getElementById('watch-video');
document.querySelectorAll('[data-review]').forEach(button => button.addEventListener('click', () => {
  const review = reviews[button.dataset.review];
  if (!review) return;
  video.pause();
  if (video.getAttribute('src') !== review.src) {
    video.poster = review.poster;
    video.src = review.src;
  }
  reviewOpener = button;
  document.getElementById('video-title').textContent = review.title;
  video.setAttribute('aria-label', review.title);
  document.querySelectorAll('[data-review]').forEach(other => other.setAttribute('aria-expanded', String(other === button)));
  videoArea.hidden = false;
  videoArea.scrollIntoView({behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block:'center'});
  video.focus();
}));
document.getElementById('close-video').addEventListener('click', () => {
  video.pause();
  videoArea.hidden = true;
  document.querySelectorAll('[data-review]').forEach(button => button.setAttribute('aria-expanded', 'false'));
  reviewOpener.focus();
});

const galleryProjects = {
  'black-swift': {title:'Suzuki Swift · Black finish', count:6, angles:['Front view','Front three-quarter view','Opposite front three-quarter view','Elevated front view','Rear three-quarter view','Rear view']},
  'red-swift': {title:'Suzuki Swift · Red finish', count:4, angles:['Front view','Front three-quarter view','Rear three-quarter view','Opposite front three-quarter view']}
};
const gallery = document.getElementById('project-gallery');
const galleryPhoto = document.getElementById('gallery-photo');
let galleryKey = 'black-swift';
let galleryIndex = 0;
let galleryOpener;
function renderGalleryPhoto() {
  const project = galleryProjects[galleryKey];
  galleryPhoto.src = '/washover/media/' + galleryKey + '-' + (galleryIndex + 1) + '.jpg';
  galleryPhoto.alt = project.title + ', finished washover, ' + project.angles[galleryIndex].toLowerCase();
  document.getElementById('gallery-title').textContent = project.title;
  document.getElementById('gallery-caption').textContent = 'Photo ' + (galleryIndex + 1) + ' of ' + project.count + ' · ' + project.angles[galleryIndex];
  document.getElementById('previous-photo').disabled = galleryIndex === 0;
  document.getElementById('next-photo').disabled = galleryIndex === project.count - 1;
}
document.querySelectorAll('[data-gallery]').forEach(button => button.addEventListener('click', () => {
  if (!galleryProjects[button.dataset.gallery]) return;
  galleryKey = button.dataset.gallery;
  galleryIndex = 0;
  galleryOpener = button;
  renderGalleryPhoto();
  gallery.showModal();
}));
function moveGalleryPhoto(direction) {
  const nextIndex = galleryIndex + direction;
  if (nextIndex < 0 || nextIndex >= galleryProjects[galleryKey].count) return;
  galleryIndex = nextIndex;
  renderGalleryPhoto();
}
document.getElementById('previous-photo').addEventListener('click', () => moveGalleryPhoto(-1));
document.getElementById('next-photo').addEventListener('click', () => moveGalleryPhoto(1));
document.getElementById('close-gallery').addEventListener('click', () => gallery.close());
gallery.addEventListener('keydown', event => {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    moveGalleryPhoto(event.key === 'ArrowLeft' ? -1 : 1);
  }
});
gallery.addEventListener('close', () => galleryOpener?.focus());

function addSummaryRow(label, value) {
  const row = document.createElement('div');
  const term = document.createElement('dt');
  const detail = document.createElement('dd');
  term.textContent = label;
  detail.textContent = value;
  row.append(term, detail);
  summary.append(row);
}

function renderPreviewReceipt(receipt) {
  summary.replaceChildren();
  const live = receipt.status === 'pending-staff-review';
  document.getElementById('success-title').textContent = live ? 'Request received by BWC' : 'Simulator request received';
  document.getElementById('success-copy').textContent = live ? 'Pending staff review — hindi pa confirmed ang visit. Walang payment na ginawa.' : 'Simulation only. Nothing was sent to BWC.';
  document.getElementById('edit-inquiry').textContent = live ? 'Start another inquiry' : 'Edit test details';
  addSummaryRow(live ? 'BWC request reference' : 'Test reference', receipt.id);
  const branch = document.getElementById('branch');
  addSummaryRow('Branch', receipt.branchName || branch.options[branch.selectedIndex].text);
  addSummaryRow('Request', intent() === 'visit' ? 'Washover visit / assessment' : 'Washover estimate');
  addSummaryRow('Vehicle', document.getElementById('vehicle').value.trim());
  addSummaryRow('Name', document.getElementById('name').value.trim());
  addSummaryRow('Mobile', document.getElementById('phone').value.trim());
  addSummaryRow('Package', packageField.options[packageField.selectedIndex].text);
  if (intent() === 'visit') {
    addSummaryRow('Visit date', visitDate.value + ' (not confirmed)');
    const time = document.getElementById('visit-time').value;
    if (time) addSummaryRow('Time', time);
  }
  const color = document.getElementById('color').value.trim();
  const notes = document.getElementById('notes').value.trim();
  if (color) addSummaryRow('Color', color);
  if (notes) addSummaryRow('Notes', notes);
  form.hidden = true;
  successPanel.hidden = false;
  successPanel.focus();
  successPanel.scrollIntoView({behavior:'smooth', block:'center'});
}

document.getElementById('edit-inquiry').addEventListener('click', () => {
  successPanel.hidden = true;
  form.hidden = false;
  document.getElementById('branch').focus();
});

if ('IntersectionObserver' in window) {
  new IntersectionObserver(entries => {
    document.querySelector('.mobile-action').classList.toggle('is-hidden', entries[0].isIntersecting);
  }, {threshold:0}).observe(document.querySelector('.form-card'));
}
syncIntent();

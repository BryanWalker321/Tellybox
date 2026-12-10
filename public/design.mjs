const $ = id => document.getElementById(id);
const wording = [
 ['kicker', 'Intro strapline', 'YOUR MEDIA. YOUR STATION.'], ['heroLine1', 'Main heading, first line', 'Your collection.'], ['heroLine2', 'Main heading, second line', 'On the air.'],
 ['description', 'Short introduction', 'Pick a channel and settle in.'], ['about', 'About your network', 'An independent television network curated by its owner.'],
 ['serviceLine', 'Service bar', 'AN INDEPENDENT TELEVISION SERVICE'], ['footerLine', 'Footer message', 'Your media. Rediscovered together.'], ['paperTitle', 'Newspaper guide title', 'The Television Times'],
 ['guideNote', 'Guide introduction', 'Find your channel in the shared live schedule.'], ['standbyMessage', 'Off-air message', 'Please stand by. Our next programme follows shortly.']
];
const colours = [['background', 'Website background', '#07131f'], ['surface', 'Panels & windows', '#10232d'], ['text', 'Main text', '#e9edda'], ['highlight', 'Headings & highlights', '#ffda43'], ['link', 'Links & secondary accents', '#81d7e0']];
export function createDesign({ save, message }) {
  let brand;
  const notice = text => { $('owner-design-status').textContent = text; message(text); };
  const container = $('owner-design-fields');
  for (const [key, label] of wording) { const wrapper = document.createElement('label'); wrapper.textContent = label; const input = document.createElement(['about', 'description'].includes(key) ? 'textarea' : 'input'); input.id = 'wording-' + key; wrapper.append(input); container.append(wrapper); }
  const palette = $('owner-palette-fields');
  for (const [key, label] of colours) { const wrapper = document.createElement('label'); wrapper.textContent = label; const input = document.createElement('input'); input.type = 'color'; input.id = 'palette-' + key; wrapper.append(input); palette.append(wrapper); }
  $('owner-design-form').addEventListener('submit', async e => { e.preventDefault(); const button = e.submitter || $('owner-design-form').querySelector('[type=submit]'); button.disabled = true; notice('Saving design & wording…'); try { const next = {}; for (const [key] of wording) next[key] = $('wording-' + key).value; next.theme = { cabinet: $('owner-cabinet').value, font: $('owner-font').value, crtDefault: $('owner-crt-default').value === 'on' }; for (const [key] of colours) next.theme[key] = $('palette-' + key).value; next.holdingImage = $('owner-holding-url').value.trim() || '/test-card-f.jpg'; next.tuningImage = $('owner-tuning-url').value; next.countdownImage = $('owner-countdown-url').value; await save(next); notice('Design, wording and screen images saved. New browsers use the chosen CRT default; existing viewers keep their preference.'); } catch (err) { notice('Could not save: ' + err.message); } finally { button.disabled = false; } });
  $('owner-upload-holding').addEventListener('click', async () => { const file = $('owner-holding-file').files[0]; if (!file) return message('Choose a holding-screen image first.'); document.dispatchEvent(new CustomEvent('owner-upload-holding', { detail: file })); });
  const setScreenImage = (type,url) => {
    $('owner-' + type + '-url').value = url;
    const preview = $('owner-' + type + '-preview');
    preview.hidden = !url;
    if (url) preview.src = url;
    else preview.removeAttribute('src');
  };
  const setTuningImage=url=>setScreenImage('tuning',url);
  const setCountdownImage=url=>setScreenImage('countdown',url);
  $('owner-upload-countdown').addEventListener('click', () => {
    const file=$('owner-countdown-file').files[0];
    if(!file)return notice('Choose a PNG or JPEG countdown background first.');
    document.dispatchEvent(new CustomEvent('owner-upload-countdown',{detail:file}));
  });
  $('owner-reset-countdown').addEventListener('click', () => {
    $('owner-countdown-file').value='';
    setCountdownImage('');
    notice('Default countdown background selected. Save design & wording to apply.');
  });
  $('owner-upload-tuning').addEventListener('click', () => {
    const file = $('owner-tuning-file').files[0];
    if (!file) return notice('Choose a PNG or JPEG tuning card first.');
    document.dispatchEvent(new CustomEvent('owner-upload-tuning', { detail: file }));
  });
  $('owner-reset-tuning').addEventListener('click', () => {
    $('owner-tuning-file').value = '';
    setTuningImage('');
    notice('Default tuning card selected. Save design & wording to apply.');
  });
  return { setTuningImage, setCountdownImage, load(value) { brand = value; for (const [key, , fallback] of wording) $('wording-' + key).value = brand[key] ?? fallback; for (const [key, , fallback] of colours) $('palette-' + key).value = brand.theme?.[key] || fallback; $('owner-cabinet').value = brand.theme?.cabinet || 'wood'; $('owner-font').value = brand.theme?.font || 'mono'; $('owner-crt-default').value = brand.theme?.crtDefault === false ? 'off' : 'on'; $('owner-holding-url').value = brand.holdingImage || '/test-card-f.jpg'; setTuningImage(brand.tuningImage || ''); setCountdownImage(brand.countdownImage || ''); } };
}

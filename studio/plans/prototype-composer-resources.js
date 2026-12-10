/* Shared attachment and link handling for the Bot chat and ticket previews. */
window.PrototypeComposerResources = (() => {
  const labels = { image: '图片', video: '视频', document: '文档', file: '文件', link: '链接' };
  const imageTypes = /^image\/(?:png|jpe?g|gif|webp|bmp|avif)$/i;
  const fileUrls = new WeakMap();

  function fileResource(file) {
    const name = file.name || '剪贴板文件';
    let kind = 'file';
    if (file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(name)) kind = 'image';
    else if (file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v|avi|mkv)$/i.test(name)) kind = 'video';
    else if (file.type.startsWith('text/') || /\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|rtf|odt)$/i.test(name)) kind = 'document';
    return { name, kind, file };
  }

  function collect(text, files = []) {
    const links = new Map();
    for (const match of text.matchAll(/https?:\/\/[^\s<>"'，。！？；、）】》]+/giu)) {
      let name = match[0].replace(/[.,:;!?]+$/u, '');
      if (name.endsWith(')') && (name.match(/\)/g)?.length ?? 0) > (name.match(/\(/g)?.length ?? 0)) name = name.slice(0, -1);
      try {
        const url = new URL(name);
        links.set(url.href, { kind: 'link', name, href: url.href });
      } catch { /* An unfinished URL stays in the draft as text. */ }
    }
    return [...files, ...links.values()];
  }

  function objectUrl(file) {
    if (!fileUrls.has(file)) fileUrls.set(file, URL.createObjectURL(file));
    return fileUrls.get(file);
  }

  function render(tray, resources, onRemove) {
    if (!tray) return;
    tray.hidden = !resources.length;
    tray.replaceChildren(...resources.map((resource) => {
      const row = document.createElement('div');
      row.className = 'resource-chip';
      const open = document.createElement(resource.href || resource.file ? 'a' : 'span');
      open.className = 'resource-item';
      open.title = resource.name;
      if (open instanceof HTMLAnchorElement) {
        open.href = resource.href ?? objectUrl(resource.file);
        open.target = '_blank';
        open.rel = 'noopener noreferrer';
        if (resource.file && !imageTypes.test(resource.file.type) && !resource.file.type.startsWith('video/')) open.download = resource.name;
      }
      if (resource.file && imageTypes.test(resource.file.type)) {
        const preview = document.createElement('img');
        preview.src = objectUrl(resource.file);
        preview.alt = '';
        open.append(preview);
      }
      const type = document.createElement('span');
      type.className = 'resource-kind';
      type.textContent = labels[resource.kind];
      const name = document.createElement('span');
      name.className = 'resource-name';
      name.textContent = resource.name;
      open.append(type, name);
      row.append(open);
      if (onRemove && resource.kind !== 'link') {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'resource-remove';
        remove.setAttribute('aria-label', `移除 ${resource.name}`);
        remove.addEventListener('click', () => onRemove(resource));
        row.append(remove);
      }
      return row;
    }));
  }

  function controls(withButton = true) {
    return `<div data-resource-list class="resource-list" aria-label="附件与链接" hidden></div><input type="file" multiple data-resource-files hidden aria-label="选择附件">${withButton ? '<div class="resource-tools"><button type="button" data-resource-add class="resource-add">添加文件</button><span>可拖入文件、粘贴图片或网址</span></div>' : ''}`;
  }

  function connect(root, field, getFiles, setFiles, enabled = () => true) {
    const input = root.querySelector('[data-resource-files]');
    const tray = root.querySelector('[data-resource-list]');
    const pick = () => { if (enabled()) input.click(); };
    const refresh = () => render(tray, enabled() ? collect(field.value, getFiles()) : [], (removed) => {
      setFiles(getFiles().filter((entry) => entry !== removed));
      refresh();
      (root.querySelector('[data-resource-add]') ?? field).focus({ preventScroll: true });
    });
    const add = (files) => {
      if (!files.length) return;
      setFiles([...getFiles(), ...Array.from(files, fileResource)]);
      refresh();
    };
    const carriesFiles = (event) => enabled() && Array.from(event.dataTransfer?.types ?? []).includes('Files');
    root.querySelector('[data-resource-add]')?.addEventListener('click', pick);
    input.addEventListener('change', () => { add(input.files); input.value = ''; });
    field.addEventListener('input', refresh);
    field.addEventListener('paste', (event) => {
      const files = enabled() && event.clipboardData?.files;
      if (!files?.length) return;
      if (!event.clipboardData.types.includes('text/plain')) event.preventDefault();
      add(files);
    });
    root.addEventListener('dragover', (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      root.setAttribute('data-resource-drop', '');
    });
    root.addEventListener('dragleave', (event) => {
      if (!root.contains(event.relatedTarget)) root.removeAttribute('data-resource-drop');
    });
    root.addEventListener('drop', (event) => {
      root.removeAttribute('data-resource-drop');
      if (!carriesFiles(event)) return;
      event.preventDefault();
      add(event.dataTransfer.files);
    });
    refresh();
    return { pick, refresh };
  }

  return { collect, connect, controls, render };
})();

import { CANDIDATE_POSITION_COUNTS, MIN_CANDIDATE_POSITION_COUNT } from './candidate-position.js';
import type { CandidateLocationSettings } from './default-candidate-locations.js';
import { escapeHtml } from './html.js';

function jsonForScript(value: unknown): string {
  const serialized = JSON.stringify(value);
  return (serialized ?? 'null').replace(/[<>&]/g, (character) => ({ '<': '\\u003c', '>': '\\u003e', '&': '\\u0026' })[character] ?? character);
}

function formatHeroSmsSyncedAt(value: Date): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(value);
}

function comboboxMarkup(position?: number, selectedId?: number, label = ''): string {
  const selectedName = escapeHtml(label);
  const inputClass = selectedName ? ' cb-selected' : '';
  const fieldName = position === undefined ? '' : ` name="candidate${position}"`;
  const positionLabel = position === undefined ? '候选地区' : `候选地区 ${position}`;
  return `<div class="candidate-row">
    <button type="button" class="candidate-handle" aria-label="调整${positionLabel}的顺序" title="拖动排序，或按方向键移动">↕</button>
    <label><span class="candidate-label">${positionLabel}</span>
      <div class="cb"><input class="cb-input${inputClass}" type="text" value="${selectedName}" placeholder="输入地区名称搜索并选择…" autocomplete="off" aria-label="${positionLabel}" aria-haspopup="listbox"><button type="button" class="cb-clear" tabindex="-1" title="清除选择">✕</button><input type="hidden"${fieldName} value="${selectedId ?? ''}"><ul class="cb-list" role="listbox"></ul></div>
    </label>
  </div>`;
}

export function candidateLocationSettingsContent(
  path: string,
  csrfToken: string,
  settings: CandidateLocationSettings,
  error?: string,
  saved = false,
): string {
  // 只把当前 HeroSMS 可查询数据嵌入页面；报价和库存不会写入默认配置。
  const locationsJson = jsonForScript(settings.locations.map((location) => {
    const quote = location.defaultPrice === undefined || location.budgetStock === undefined ? '暂无报价' : `默认价 ${location.defaultPrice.toString()}，预算内可取 ${location.budgetStock}`;
    return [location.id, `${location.name}，${quote}`];
  }));
  const configuredByPosition = new Map(settings.configuredLocations.map((location) => [location.position, location]));
  const candidateCount = settings.configurationComplete ? settings.configuredLocations.length : MIN_CANDIDATE_POSITION_COUNT;
  const configuredPositions = Array.from({ length: candidateCount }, (_, index) => configuredByPosition.get(index + 1));
  const initialLabels = configuredPositions.map((configured) => {
    const selectedLocation = configured ? settings.locations.find((location) => location.id === configured.countryId) : undefined;
    return configured?.countryName
      ? `${configured.countryName}${selectedLocation ? `，${selectedLocation.defaultPrice === undefined || selectedLocation.budgetStock === undefined ? '暂无报价' : `默认价 ${selectedLocation.defaultPrice.toString()}，预算内可取 ${selectedLocation.budgetStock}`}` : `，地区 ID ${configured.countryId}`}`
      : '';
  });
  const comboboxes = configuredPositions.map((location, position) => comboboxMarkup(position + 1, location?.countryId, initialLabels[position])).join('');
  const countOptions = CANDIDATE_POSITION_COUNTS
    .map((count) => `<option value="${count}"${count === candidateCount ? ' selected' : ''}>${count}</option>`).join('');
  const comboboxTemplate = `<template id="candidate-location-template">${comboboxMarkup()}</template>`;
  const comboboxScript = `<script>
    (() => {
      const locations = ${locationsJson};
      const container = document.getElementById('candidate-locations');
      const count = document.getElementById('candidate-count');
      const template = document.getElementById('candidate-location-template');
      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
      const rowAnimations = new WeakMap();
      let drag;

      function highlight(option, name, query) {
        const index = query ? name.toLowerCase().indexOf(query.toLowerCase()) : -1;
        if (index < 0) {
          option.textContent = name;
          return;
        }
        const mark = document.createElement('span');
        mark.className = 'cb-hl';
        mark.textContent = name.slice(index, index + query.length);
        option.append(name.slice(0, index), mark, name.slice(index + query.length));
      }

      function initialize(row) {
        const input = row.querySelector('.cb-input');
        const clear = row.querySelector('.cb-clear');
        const selected = row.querySelector('input[type=hidden]');
        const list = row.querySelector('.cb-list');
        let selectedLabel = input.value;
        let activeIndex = -1;

        function pick(id, name) {
          selected.value = id;
          selectedLabel = name;
          input.value = name;
          input.classList.add('cb-selected');
          list.classList.remove('cb-open');
        }

        function render(query) {
          list.replaceChildren();
          activeIndex = -1;
          for (const [id, name] of locations) {
            if (query && !name.toLowerCase().includes(query.toLowerCase())) continue;
            const option = document.createElement('li');
            option.className = 'cb-opt';
            option.setAttribute('role', 'option');
            option.dataset.id = id;
            option.dataset.name = name;
            highlight(option, name, query);
            option.addEventListener('mousedown', (event) => {
              event.preventDefault();
              pick(id, name);
            });
            list.append(option);
          }
          if (!list.children.length) {
            const empty = document.createElement('li');
            empty.className = 'cb-empty';
            empty.textContent = '无匹配地区';
            list.append(empty);
          }
          list.classList.add('cb-open');
        }

        input.addEventListener('focus', () => render(selected.value ? '' : input.value));
        input.addEventListener('input', () => {
          if (input.value !== selectedLabel) {
            selected.value = '';
            selectedLabel = '';
            input.classList.remove('cb-selected');
          }
          render(input.value);
        });
        input.addEventListener('blur', () => {
          list.classList.remove('cb-open');
          input.value = selectedLabel;
        });
        input.addEventListener('keydown', (event) => {
          const options = Array.from(list.querySelectorAll('.cb-opt'));
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            activeIndex = Math.max(0, Math.min(activeIndex + step, options.length - 1));
            options.forEach((option, index) => option.classList.toggle('cb-active', index === activeIndex));
            options[activeIndex]?.scrollIntoView({ block: 'nearest' });
          } else if (event.key === 'Enter' && options[activeIndex]) {
            event.preventDefault();
            const option = options[activeIndex];
            pick(option.dataset.id, option.dataset.name);
          } else if (event.key === 'Escape') {
            input.blur();
          }
        });
        clear.addEventListener('click', () => {
          selected.value = '';
          selectedLabel = '';
          input.value = '';
          input.classList.remove('cb-selected');
          input.focus();
        });
      }

      function renumber() {
        Array.from(container.children).forEach((row, index) => {
          const position = index + 1;
          const label = '候选地区 ' + position;
          row.querySelector('.candidate-label').textContent = label;
          row.querySelector('.candidate-handle').setAttribute('aria-label', '调整' + label + '的顺序');
          row.querySelector('.cb-input').setAttribute('aria-label', label);
          row.querySelector('input[type=hidden]').name = 'candidate' + position;
        });
      }

      function translateY(offset) {
        return 'translateY(' + offset + 'px)';
      }

      function slideToPosition(row, offset) {
        if (reducedMotion.matches || Math.abs(offset) < 1) return;
        const animation = row.animate([
          { transform: translateY(offset) },
          { transform: 'none' },
        ], { duration: 180, easing: 'cubic-bezier(.2,.7,.3,1)' });
        rowAnimations.set(row, animation);
      }

      function move(row, target) {
        const rows = Array.from(container.children);
        // 从仍在动画中的实际位置开始，让连续跨行时的位移保持连贯。
        const movingRows = rows.filter((item) => item !== drag?.row);
        const tops = movingRows.map((item) => item.getBoundingClientRect().top);
        movingRows.forEach((item) => rowAnimations.get(item)?.cancel());
        container.insertBefore(row, rows.indexOf(row) < rows.indexOf(target) ? target.nextSibling : target);
        renumber();
        movingRows.forEach((item, index) => slideToPosition(item, tops[index] - item.getBoundingClientRect().top));
      }

      Array.from(container.children).forEach(initialize);
      count.addEventListener('change', () => {
        const limit = Number(count.value);
        while (container.children.length > limit) container.lastElementChild.remove();
        while (container.children.length < limit) {
          const row = template.content.firstElementChild.cloneNode(true);
          initialize(row);
          container.append(row);
        }
        renumber();
      });

      container.addEventListener('pointerdown', (event) => {
        const handle = event.target.closest('.candidate-handle');
        if (!handle || event.button !== 0 || drag) return;
        const row = handle.closest('.candidate-row');
        drag = {
          row,
          pointerId: event.pointerId,
          startY: event.clientY,
          grabY: event.clientY - row.getBoundingClientRect().top,
          offset: 0,
          active: false,
        };
        container.setPointerCapture(event.pointerId);
      });
      container.addEventListener('pointermove', (event) => {
        if (drag?.pointerId !== event.pointerId) return;
        const row = drag.row;
        if (!drag.active) {
          if (Math.abs(event.clientY - drag.startY) < 4) return;
          drag.active = true;
          rowAnimations.get(row)?.cancel();
          row.classList.add('is-dragging');
        }
        const top = event.clientY - drag.grabY - container.getBoundingClientRect().top;
        const center = top + row.offsetHeight / 2;
        const rows = Array.from(container.children);
        const index = rows.indexOf(row);
        // 用布局位置判断是否跨过相邻位置的中线，避免动画本身反复触发排序。
        const target = rows.find((item, i) => i < index && center <= item.offsetTop + item.offsetHeight / 2)
          ?? rows.findLast((item, i) => i > index && center >= item.offsetTop + item.offsetHeight / 2);
        if (target) move(row, target);
        drag.offset = top - row.offsetTop;
        row.style.transform = translateY(drag.offset);
      });
      container.addEventListener('lostpointercapture', (event) => {
        if (drag?.pointerId !== event.pointerId) return;
        const { row, offset } = drag;
        drag = undefined;
        row.classList.remove('is-dragging');
        row.style.transform = '';
        slideToPosition(row, offset);
      });
      container.addEventListener('keydown', (event) => {
        const handle = event.target.closest('.candidate-handle');
        if (!handle || drag || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
        event.preventDefault();
        const row = handle.closest('.candidate-row');
        const target = event.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
        if (!target) return;
        move(row, target);
        handle.focus();
      });
      document.addEventListener('click', (event) => {
        if (!event.target.closest('.cb')) {
          container.querySelectorAll('.cb-open').forEach((list) => list.classList.remove('cb-open'));
        }
      });
    })();
  </script>`;
  const errorMarkup = error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : '';
  const savedBadge = saved
    ? `<span id="save-toast" role="status" aria-live="polite" style="margin-left:.75rem;color:#166534;font-size:.875rem">✓ 已保存</span><script>(()=>{setTimeout(()=>{const t=document.getElementById('save-toast');if(t)t.remove();history.replaceState(null,'',location.pathname);},3000);})();<\/script>`
    : '';
  let heroStatus: string;
  if (settings.heroSmsStatus === 'ready') {
    heroStatus = '<p><strong>HeroSMS 已连接</strong></p>';
  } else if (settings.heroSmsStatus === 'refreshing' && settings.heroSmsSyncedAt) {
    heroStatus = `<p role="status">HeroSMS 正在后台刷新；当前显示 ${escapeHtml(formatHeroSmsSyncedAt(settings.heroSmsSyncedAt))} 的最近成功数据。</p>`;
  } else if (settings.heroSmsStatus === 'stale' && settings.heroSmsSyncedAt) {
    heroStatus = `<p class="error" role="status">HeroSMS 最近一次后台刷新失败，将自动重试；当前显示 ${escapeHtml(formatHeroSmsSyncedAt(settings.heroSmsSyncedAt))} 的最近成功数据，余额、报价和库存可能已变化。</p>`;
  } else if (settings.heroSmsStatus === 'loading') {
    heroStatus = '<p role="status">正在后台读取 HeroSMS 设置；以下暂时显示数据库中已保存的候选位置。</p>';
  } else {
    heroStatus = '<p class="error" role="alert">暂时无法读取 HeroSMS 设置；以下仅显示数据库中已保存的候选位置。</p>';
  }
  heroStatus += savedBadge;
  const balanceMarkup = settings.balance === undefined ? '' : `<p>余额：${settings.balance.toFixed(2)}</p>`;
  const configurationWarning = settings.configurationComplete
    ? ''
    : '<p class="error" role="alert">当前默认候选位置配置不完整，请重新选择并保存。</p>';
  return `<section class="settings">${heroStatus}${balanceMarkup}${configurationWarning}${errorMarkup}<form method="post" action="/${path}/settings"><input type="hidden" name="csrf" value="${csrfToken}"><label for="candidate-count">候选位置数量<select id="candidate-count" name="candidateCount">${countOptions}</select></label><div id="candidate-locations">${comboboxes}</div><label for="max-price">每号最高价<input id="max-price" type="number" name="maxPricePerNumber" min="0" step="any" value="${settings.maxPricePerNumber.toString()}" required></label><button type="submit">保存默认候选地区</button></form></section>${comboboxTemplate}${comboboxScript}`;
}

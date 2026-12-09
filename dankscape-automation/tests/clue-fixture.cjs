'use strict';

function clueContent({ type = 'Deed', prompt = 'Give the dead their due at the Inn\'s altar; the bones know the way.', tier = 'Easy', index = 1, total = { Easy: 2, Medium: 3, Hard: 4 }[tier], body = '', progress = 0, goal = 20, idle = false } = {}) {
  const read = `<form method="post"><input name="csrf" type="hidden" value="fixture-token"><input name="action" type="hidden" value="read"><button type="submit">📜 Read ${tier === 'Easy' ? 'an' : 'a'} ${tier} scroll</button></form>`;
  return `<h1>🗺️ Clue Trails</h1>${idle ? read : `<div class="card"><h3>Current trail (${tier}) — step ${index} of ${total} <span>${type}</span></h3><p>“${prompt}”</p>
    <form method="post" id="clue-form"><input name="csrf" type="hidden" value="fixture-token"><input name="action" type="hidden" value="answer">
    ${type === 'Deed' ? `<p>Progress since this step began: <strong>${progress} / ${goal}</strong></p>` : body}
    <button type="submit" id="clue-submit">${type === 'Deed' ? '🔍 Check the riddle' : '🔍 Submit answer'}</button></form></div>`}`;
}

// The current live Easy nonogram supplied this DOM shape and these hints.
function nonogramContent(rows = [[3], [2], [2], [2, 2], [1, 1]], columns = [[1, 1], [1, 2], [1], [1, 2], [1, 3]], bits = '0'.repeat(rows.length ** 2)) {
  const size = rows.length;
  return clueContent({ type: 'Nonogram', prompt: 'Paint the squares to match the row and column hints.', body:
    `<div style="display:grid;grid-template-columns:70px repeat(${size},40px);gap:4px"><div></div>${columns.map(runs => `<div>${runs.length ? runs.join('<br>') : '0'}</div>`).join('')}
    ${rows.map((runs, row) => `<div>${runs.length ? runs.join(' ') : '0'}</div>${Array.from({ length: size }, (_, col) => `<button type="button" class="nono" data-i="${row * size + col}" style="width:40px;height:40px;background:#1a120a"></button>`).join('')}`).join('')}</div>
    <input type="hidden" id="nono-cells" name="cells" value="${bits}">` });
}

function cipherContent({ saying = 'NO CAPE WITHOUT A HUNDRED NIGHTS', shift = 11, declared = true, ...step } = {}) {
  const encoded = saying.replace(/[A-Za-z]/g, c => {
    const base = c >= 'a' ? 97 : 65;
    return String.fromCharCode(base + (c.charCodeAt(0) - base + shift) % 26);
  });
  return clueContent({ type: 'Cipher', index: 2, ...step,
    prompt: `A Caesar cipher hides a saying of the realm. Every letter was shifted by the same amount${declared ? ` — by ${shift} places` : ''}. Write the true words.`,
    body: `<p style="font-family:monospace">${encoded}</p><input name="answer" placeholder="Write the decoded saying">` });
}

function codebreakerContent(history = [], runeCount = 4, { tier = runeCount === 6 ? 'Medium' : 'Easy', ...step } = {}) {
  const runes = ['🔥', '💧', '🌿', '⚡', '🌑', '✨'].slice(0, runeCount), limit = { Easy: 12, Medium: 10, Hard: 8 }[tier];
  return clueContent({ type: 'Codebreaker', tier, ...step,
    prompt: `A four-rune lock, ${runeCount} runes to choose from, repeats allowed. Each guess earns pegs: ● right rune, right place; ○ right rune, wrong place. ${limit} guesses before the lock resets.`,
    body: `<p>Runes: ${runes.map((rune, i) => `${i + 1}=${rune}`).join(' ')}</p><div>${Array.from({ length: 4 }, (_, i) => `<select name="g${i}">${runes.map((rune, j) => `<option value="${j + 1}">${rune}</option>`).join('')}</select>`).join('')}<input type="hidden" name="guess" id="cb-guess"></div>
      ${history.length ? `<table class="data"><thead><tr><th>#</th><th>Guess</th><th>Pegs</th></tr></thead><tbody>${history.map(({ guess, exact, misplaced }, i) => `<tr><td>${i + 1}</td><td>${Array.from(guess, digit => runes[Number(digit) - 1]).join('')}</td><td>${'●'.repeat(exact)}${'○'.repeat(misplaced)}</td></tr>`).join('')}</tbody></table><p>${limit - history.length} guesses left before the lock resets.</p>` : ''}`
  }).replace('🔍 Submit answer', '🔍 Try the lock');
}

function lightsOutContent(initial = '1011010100010100011100111', step = {}) {
  return clueContent({ type: 'Lights Out', tier: 'Medium', ...step,
    prompt: 'Five by five, every lamp you touch flips itself and its neighbours. Darken them all.',
    body: `<div id="lights" data-state="${initial}" style="display:grid;grid-template-columns:repeat(5,44px);gap:6px">${Array.from(initial, (_, i) => `<button type="button" data-i="${i}" style="width:44px;height:44px"></button>`).join('')}</div>
      <input type="hidden" name="presses" id="lights-presses"><p>Presses: <span id="lights-count">0</span> · <a href="#" id="lights-reset">reset</a></p>` });
}

function wireLightsOut(document) {
  const grid = document.getElementById('lights');
  if (!grid) return;
  const cells = Array.from(grid.querySelectorAll('button')), output = document.getElementById('lights-presses');
  const count = document.getElementById('lights-count');
  let board = Array.from(grid.dataset.state, Number), presses = [];
  const render = () => {
    cells.forEach((cell, i) => {
      cell.style.background = board[i] ? 'var(--brass-hi,#f0c860)' : 'var(--bg-deep,#1a120a)';
      cell.style.boxShadow = board[i] ? '0 0 10px rgba(240,200,96,.6)' : 'none';
    });
    count.textContent = String(presses.length);
    // Payload encoding is modeled; production relies on native clicks, the
    // visible lamp state and press count, without assuming this serialization.
    output.value = presses.join(',');
  };
  cells.forEach((cell, i) => cell.addEventListener('click', () => {
    presses.push(i);
    for (let j = 0; j < 25; j += 1) if (j === i || (Math.abs(j - i) === 1 && Math.floor(j / 5) === Math.floor(i / 5)) || Math.abs(j - i) === 5) board[j] ^= 1;
    render();
  }));
  document.getElementById('lights-reset').addEventListener('click', event => {
    event.preventDefault(); board = Array.from(grid.dataset.state, Number); presses = []; render();
  });
  render();
}

function wireCodebreaker(document) {
  const output = document.getElementById('cb-guess');
  if (output) output.form.addEventListener('submit', () => {
    output.value = ['g0', 'g1', 'g2', 'g3'].map(name => output.form.querySelector(`[name="${name}"]`).value).join('');
  });
}

module.exports = { clueContent, nonogramContent, cipherContent, codebreakerContent, wireCodebreaker, lightsOutContent, wireLightsOut };

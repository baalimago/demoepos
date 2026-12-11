// The page that explains votes: the rules with the numbers the server uses, the reader's own
// balance, and this month's open books. Everything from the server goes in with textContent.
const $ = id => document.getElementById(id);
const money = (amount, currency, digits = 2) => { try { return new Intl.NumberFormat('en', { style: 'currency', currency: currency.toUpperCase(), minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount); } catch { return `${amount} ${currency}`; } };
const monthName = month => new Date(`${month}-01T00:00:00Z`).toLocaleString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function show(view) {
  $('books-title').textContent = monthName(view.month);
  $('bill').textContent = money(view.billUsd, 'usd');
  $('received').textContent = view.packs ? money(view.received, view.currency) : 'Nothing yet';
  $('test-mode').hidden = !view.testMode;
  $('rule-earn').textContent = `You earn votes by taking part: ${view.earn.won} each time an option you voted for wins, and ${view.earn.idea} when an option you wrote yourself is approved for a vote.`;
  $('rule-buy').hidden = $('terms').hidden = !view.buying;
  $('rule-buy').textContent = `You can also buy votes: ${view.votesPerUnit} for ${money(1, view.currency, 0)}, any amount. That money pays for writing and painting the chapters.`;
  $('buy-card').hidden = !view.buying;
  $('buy-lead').textContent = `${view.votesPerUnit} votes for ${money(1, view.currency, 0)}. The money pays for writing and painting the chapters.`;
  $('buy').hidden = !view.mine; $('buy-signin').hidden = Boolean(view.mine);
  const amounts = $('amounts');
  if (amounts.children.length <= 1) {
    [1, 5, 20].forEach((amount, index) => {
      const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'amount', value: String(amount), checked: index === 0 });
      input.onchange = () => { custom.value = ''; };
      const label = document.createElement('label');
      label.append(input, ` ${money(amount, view.currency, 0)} · ${amount * view.votesPerUnit}`);
      amounts.append(label);
    });
    const custom = Object.assign(document.createElement('input'), { type: 'number', id: 'custom', min: '1', max: String(view.max), step: '1', placeholder: 'Other' });
    custom.setAttribute('aria-label', `Another whole amount, up to ${view.max}`);
    custom.oninput = () => { if (custom.value) amounts.querySelectorAll('[name=amount]').forEach(input => { input.checked = false; }); };
    amounts.append(custom);
  }
  if (view.mine) { $('mine').hidden = false; $('mine').textContent = `You have ${view.mine.balance} vote${view.mine.balance === 1 ? '' : 's'} in your balance.`; }
}

async function call(path, body) {
  const response = await fetch(path, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(answer.error || 'That did not work. Try again in a moment.');
  return answer;
}

$('buy').addEventListener('submit', async event => {
  event.preventDefault();
  $('error').textContent = ''; $('go').disabled = true;
  try {
    const amount = Number($('custom').value || new FormData(event.target).get('amount'));
    const { url } = await call('/api/votes/buy', { amount, back: '/support' });
    location.assign(url);
  } catch (error) { $('error').textContent = error.message; $('go').disabled = false; }
});

// Back from Stripe: the address carries the session, and the server asks Stripe what became of it.
const back = new URLSearchParams(location.search).get('paid');
if (back) history.replaceState(null, '', location.pathname);
try {
  if (back) {
    const answer = await call('/api/support/confirm', { session: back });
    const note = $('thanks');
    note.hidden = false;
    note.textContent = answer.payment.status === 'paid'
      ? `Thank you. ${answer.payment.votes} votes are in your balance.`
      : 'Stripe has not confirmed the payment yet. If you paid, your votes will show within a few minutes.';
    show(answer);
  } else show(await call('/api/support'));
} catch {
  $('where').textContent = 'The numbers could not be loaded just now.';
}

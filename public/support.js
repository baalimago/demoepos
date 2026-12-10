// The support page: this month's open books, the supporter pass and the list of supporters.
// Everything from the server goes in with textContent, never as HTML.
const $ = id => document.getElementById(id);
const money = (amount, currency) => { try { return new Intl.NumberFormat('en', { style: 'currency', currency: currency.toUpperCase() }).format(amount); } catch { return `${amount} ${currency}`; } };
const monthName = month => new Date(`${month}-01T00:00:00Z`).toLocaleString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
let currency = 'eur';

function show(view) {
  currency = view.currency;
  $('books-title').textContent = monthName(view.month);
  $('bill').textContent = money(view.billUsd, 'usd');
  $('received').textContent = view.passes ? `${money(view.received, view.currency)} from ${view.passes} pass${view.passes === 1 ? '' : 'es'}` : 'None yet';
  $('test-mode').hidden = !view.testMode;
  $('pass').hidden = !view.offered;
  $('not-yet').hidden = view.offered;
  if (view.mine) { $('mine').hidden = false; $('mine').textContent = `You hold a pass since ${new Date(view.mine.since).toLocaleDateString('en', { day: 'numeric', month: 'long', year: 'numeric' })}. Thank you.`; }
  const amounts = $('amounts');
  if (amounts.children.length <= 1) view.amounts.forEach((amount, index) => {
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'amount', value: String(amount), checked: index === 0 });
    const label = document.createElement('label');
    label.append(input, ` ${money(amount, view.currency).replace(/\.00$/, '')}`);
    amounts.append(label);
  });
  $('list-card').hidden = view.supporters.length === 0;
  $('supporters').replaceChildren(...view.supporters.map(person => Object.assign(document.createElement('li'), { textContent: person.name })));
}

async function call(path, body) {
  const response = await fetch(path, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(answer.error || 'That did not work. Try again in a moment.');
  return answer;
}

$('listed').addEventListener('change', event => { $('name-row').hidden = !event.target.checked; if (event.target.checked) $('name').focus(); });
$('pass').addEventListener('submit', async event => {
  event.preventDefault();
  $('error').textContent = '';
  $('go').disabled = true;
  try {
    const amount = Number(new FormData(event.target).get('amount'));
    const { url } = await call('/api/support/checkout', { amount, listed: $('listed').checked, name: $('name').value });
    location.assign(url);
  } catch (error) { $('error').textContent = error.message; $('go').disabled = false; }
});

// Back from Stripe: the address carries the session, and the server asks Stripe what became of it.
const back = new URLSearchParams(location.search).get('thanks');
if (back) history.replaceState(null, '', location.pathname);
try {
  if (back) {
    const answer = await call('/api/support/confirm', { session: back });
    const note = $('thanks');
    note.hidden = false;
    note.textContent = answer.payment.status === 'paid'
      ? `Thank you. Your ${money(answer.payment.amount, answer.payment.currency).replace(/\.00$/, '')} pass is in, and it goes to the next chapters.`
      : 'Stripe has not confirmed the payment yet. If you paid, it will show here within a few minutes.';
    show(answer);
  } else show(await call('/api/support'));
} catch (error) {
  $('not-yet').hidden = false;
  $('not-yet').textContent = back ? 'We could not check that payment just now. If you paid, it will show here shortly.' : 'The books could not be loaded just now.';
}

const $ = (id) => document.getElementById(id);
const fail = (m) => { $('err').textContent = m; $('err').hidden = !m; };

async function submit() {
  fail('');
  const secret = $('pw').value;
  if (!secret) return fail('Enter your password.');
  const res = await fetch('/auth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ secret }),
  });
  if (res.ok) { location.href = '/'; return; }
  fail('Wrong password.');
}

$('go').addEventListener('click', submit);
$('pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

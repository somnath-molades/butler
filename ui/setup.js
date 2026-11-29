const $ = (id) => document.getElementById(id);
const fail = (m) => { $('err').textContent = m; $('err').hidden = !m; };

$('go').addEventListener('click', async () => {
  fail('');
  const token = $('token').value.trim();
  const password = $('pw').value;
  if (!token) return fail('Paste the setup code from your server.');
  if (password.length < 8) return fail('Password must be at least 8 characters.');
  if (password !== $('pw2').value) return fail('The passwords don\'t match.');
  const res = await fetch('/api/setup/password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, password }),
  });
  if (res.ok) { location.href = '/'; return; }
  const r = await res.json().catch(() => ({}));
  fail(r.reason || 'Setup failed — try again.');
});

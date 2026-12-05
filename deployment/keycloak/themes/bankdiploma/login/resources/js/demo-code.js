document.addEventListener('DOMContentLoaded', () => {
  const panel = document.querySelector('#bank-demo-code-dialog');
  const login = document.querySelector('#kc-otp-login-form');
  const input = login?.querySelector('#otp');
  if (!(panel instanceof HTMLDialogElement) || !(input instanceof HTMLInputElement)) return;

  const value = panel.querySelector('#bank-demo-code');
  const expiration = panel.querySelector('#bank-demo-code-expiry');
  const use = panel.querySelector('#bank-demo-code-use');
  const deadline = Date.now() + Number(panel.dataset.remaining) * 1000;
  const show = document.createElement('button');
  show.type = 'button';
  show.className = 'pf-v5-c-button pf-m-link';
  show.textContent = 'Показать учебный код';
  login.after(show);

  function update() {
    const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    expiration.textContent = seconds ? `Осталось ${seconds} с` : 'Срок действия кода истёк.';
    use.textContent = seconds ? 'Вставить код' : 'Получить новый код';
    return seconds;
  }

  show.addEventListener('click', () => panel.showModal());
  use.addEventListener('click', () => {
    if (!update()) {
      // An omitted OTP asks Keycloak to redraw the same password-verified challenge.
      input.disabled = true;
      HTMLFormElement.prototype.submit.call(login);
      return;
    }
    input.value = value.textContent.trim();
    panel.close();
    input.focus();
  });
  update();
  setInterval(update, 500);
  panel.showModal();
});

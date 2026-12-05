<#macro content>
  <p class="bank-demo-notice">${msg("bankDemoNotice")}</p>
  <#if bankDemoCode??>
    <dialog id="bank-demo-code-dialog" aria-labelledby="bank-demo-code-title" data-remaining="${bankDemoCodeRemaining?c}">
      <h2 id="bank-demo-code-title">Учебный банк</h2>
      <p>Код для входа на демонстрационный стенд</p>
      <p><output id="bank-demo-code" aria-label="Одноразовый код">${bankDemoCode}</output></p>
      <p id="bank-demo-code-expiry"></p>
      <form method="dialog">
        <button id="bank-demo-code-use" type="button" class="pf-v5-c-button pf-m-primary">Вставить код</button>
        <button type="submit" class="pf-v5-c-button pf-m-link">Закрыть</button>
      </form>
    </dialog>
  </#if>
</#macro>

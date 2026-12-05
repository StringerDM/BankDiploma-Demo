package ru.bankdiploma.demo;

import java.util.regex.Pattern;
import jakarta.ws.rs.core.Response;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.authenticators.browser.OTPFormAuthenticator;
import org.keycloak.authentication.authenticators.browser.OTPFormAuthenticatorFactory;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.credential.OTPCredentialModel;
import org.keycloak.models.utils.TimeBasedOTP;

public final class DemoCodeFactory extends OTPFormAuthenticatorFactory {
    private static final Pattern STUDY_USERS = Pattern.compile(
        "obs-20261001-(train(-r1)?|smoke|p(0[1-9]|10)-[ow])"
    );

    private static final OTPFormAuthenticator AUTHENTICATOR = new OTPFormAuthenticator() {
        @Override
        protected Response challenge(AuthenticationFlowContext context, String error, String field) {
            var user = context.getUser();
            var realm = context.getRealm();
            var client = context.getAuthenticationSession().getClient();
            if (user != null && user.isEnabled() && "bank".equals(realm.getName())
                    && "bank-web".equals(client.getClientId()) && allowed(user.getUsername())) {
                // Add only the current demonstration code to Keycloak's password-verified challenge.
                var credential = getCredentialProvider(context.getSession())
                    .getDefaultCredential(context.getSession(), realm, user);
                if (credential != null) {
                    var config = credential.getOTPCredentialData();
                    if (OTPCredentialModel.TOTP.equals(config.getSubType()) && config.getDigits() == 6) {
                        var generator = new TimeBasedOTP(config.getAlgorithm(), 6, config.getPeriod(), 0);
                        long periodMs = config.getPeriod() * 1000L;
                        long now = System.currentTimeMillis();
                        var form = context.form();
                        form.setAttribute("bankDemoCode", generator.generateTOTP(credential.getDecodedSecret()));
                        form.setAttribute("bankDemoCodeRemaining", Math.max(0, periodMs - now % periodMs - 350) / 1000);
                    }
                }
            }
            return super.challenge(context, error, field);
        }
    };

    static boolean allowed(String username) {
        return switch (System.getenv().getOrDefault("BANK_DEMO_CODE_MODE", "")) {
            case "reviewer" -> "demo-reviewer".equals(username);
            case "study" -> STUDY_USERS.matcher(username).matches();
            default -> false;
        };
    }

    @Override
    public Authenticator create(KeycloakSession session) {
        return AUTHENTICATOR;
    }

    @Override
    public int order() {
        return 1;
    }
}

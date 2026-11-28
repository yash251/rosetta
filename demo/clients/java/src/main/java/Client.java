// A wall tile. Reads the demo flags through Rosetta with the stock OpenFeature
// Java SDK and the OFREP provider from java-sdk-contrib, and tells the wall what it got.
// There is no Flagsmith SDK here, and nothing Flagsmith-specific but the API key.

import com.fasterxml.jackson.databind.ObjectMapper;
import com.google.common.collect.ImmutableList;
import com.google.common.collect.ImmutableMap;
import dev.openfeature.contrib.providers.ofrep.OfrepProvider;
import dev.openfeature.contrib.providers.ofrep.OfrepProviderOptions;
import dev.openfeature.sdk.EvaluationContext;
import dev.openfeature.sdk.FlagEvaluationDetails;
import dev.openfeature.sdk.ImmutableContext;
import dev.openfeature.sdk.MutableStructure;
import dev.openfeature.sdk.OpenFeatureAPI;
import dev.openfeature.sdk.Value;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public class Client {
    static final String ROSETTA_URL = env("ROSETTA_URL", "http://localhost:8080").replaceAll("/+$", "");
    static final String WALL_URL = env("WALL_URL", "http://localhost:3000").replaceAll("/+$", "");
    static final String ENVIRONMENT_KEY = env("FLAGSMITH_ENVIRONMENT_KEY", "rosetta-demo-key");
    static final long INTERVAL_MS = intervalMs();

    static final EvaluationContext CONTEXT = new ImmutableContext("wall-java");
    static final ObjectMapper JSON = new ObjectMapper();
    // HTTP/1.1 with a string body, so the report goes out with a Content-Length.
    static final HttpClient HTTP = HttpClient.newBuilder()
            .version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    public static void main(String[] args) throws Exception {
        OpenFeatureAPI api = OpenFeatureAPI.getInstance();
        api.setProviderAndWait(OfrepProvider.constructProvider(OfrepProviderOptions.builder()
                .baseUrl(ROSETTA_URL)
                .headers(ImmutableMap.of("X-API-Key", ImmutableList.of(ENVIRONMENT_KEY)))
                .build()));
        dev.openfeature.sdk.Client client = api.getClient();

        System.out.printf("Java tile: reading flags from %s every %dms%n", ROSETTA_URL, INTERVAL_MS);
        for (;;) {
            tick(client);
            Thread.sleep(INTERVAL_MS);
        }
    }

    /** Each flag is read as its own type, with the default this program would use without it. */
    static Map<String, Object> readFlags(dev.openfeature.sdk.Client client) {
        Value bannerDefault = new Value(new MutableStructure().add("text", "(code default)"));
        List<FlagEvaluationDetails<?>> details = List.of(
                client.getBooleanDetails("party_mode", false, CONTEXT),
                client.getStringDetails("headline", "(code default)", CONTEXT),
                client.getStringDetails("accent_colour", "#3a3f4b", CONTEXT),
                client.getIntegerDetails("pulse_seconds", 0, CONTEXT),
                client.getObjectDetails("banner", bannerDefault, CONTEXT));

        Map<String, Object> flags = new LinkedHashMap<>();
        for (FlagEvaluationDetails<?> detail : details) {
            if (detail.getErrorCode() != null) {
                System.err.printf("%s fell back to its code default: %s %s%n", detail.getFlagKey(),
                        detail.getErrorCode(), detail.getErrorMessage() == null ? "" : detail.getErrorMessage());
            }
            // An object flag comes back as an OpenFeature Value holding a structure; unwrap it to a plain map.
            Object value = detail.getValue();
            if (value instanceof Value wrapped) {
                value = wrapped.isStructure() ? wrapped.asStructure().asObjectMap() : wrapped.asObject();
            }
            flags.put(detail.getFlagKey(), value);
        }
        return flags;
    }

    static void tick(dev.openfeature.sdk.Client client) {
        try {
            Map<String, Object> tile = new LinkedHashMap<>();
            tile.put("id", "java");
            tile.put("language", "Java");
            tile.put("sdk", "dev.openfeature:sdk");
            tile.put("provider", "dev.openfeature.contrib.providers:ofrep");
            tile.put("flags", readFlags(client));

            HttpRequest request = HttpRequest.newBuilder(URI.create(WALL_URL + "/api/report"))
                    .timeout(Duration.ofSeconds(5))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(tile)))
                    .build();
            HttpResponse<String> response = HTTP.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() >= 300) {
                System.err.printf("The wall answered %d: %s%n", response.statusCode(), response.body());
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (Exception e) {
            System.err.printf("Could not report to the wall: %s%n", e);
        }
    }

    /** INTERVAL_MS when it is a positive whole number, otherwise two seconds. */
    static long intervalMs() {
        String raw = env("INTERVAL_MS", "2000");
        try {
            long value = Long.parseLong(raw);
            if (value > 0) {
                return value;
            }
        } catch (NumberFormatException e) {
            // Falls through to the default.
        }
        System.err.printf("INTERVAL_MS must be a positive whole number, not \"%s\"; using 2000%n", raw);
        return 2000;
    }

    static String env(String name, String fallback) {
        String value = System.getenv(name);
        return value == null || value.isEmpty() ? fallback : value;
    }
}

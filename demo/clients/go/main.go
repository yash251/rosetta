// A wall tile. Reads the demo flags through Rosetta with the stock OpenFeature
// Go SDK and the community OFREP provider, and tells the wall what it got.
// There is no Flagsmith SDK here, and nothing Flagsmith-specific but the API key.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/open-feature/go-sdk-contrib/providers/ofrep"
	"github.com/open-feature/go-sdk/openfeature"
)

func env(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

var (
	rosettaURL     = strings.TrimRight(env("ROSETTA_URL", "http://localhost:8080"), "/")
	wallURL        = strings.TrimRight(env("WALL_URL", "http://localhost:3000"), "/")
	environmentKey = env("FLAGSMITH_ENVIRONMENT_KEY", "rosetta-demo-key")
	evalContext    = openfeature.NewEvaluationContext("wall-go", nil)
	wall           = &http.Client{Timeout: 5 * time.Second}
)

type report struct {
	ID       string         `json:"id"`
	Language string         `json:"language"`
	SDK      string         `json:"sdk"`
	Provider string         `json:"provider"`
	Flags    map[string]any `json:"flags"`
}

// fellBack logs a flag that could not be evaluated; the program carries on with its code default.
func fellBack(flag string, err error) {
	if err != nil {
		log.Printf("%s fell back to its code default: %v", flag, err)
	}
}

// readFlags reads each flag as its own type, with the default this program would use without it.
func readFlags(ctx context.Context, client *openfeature.Client) map[string]any {
	partyMode, err := client.BooleanValue(ctx, "party_mode", false, evalContext)
	fellBack("party_mode", err)
	headline, err := client.StringValue(ctx, "headline", "(code default)", evalContext)
	fellBack("headline", err)
	accentColour, err := client.StringValue(ctx, "accent_colour", "#3a3f4b", evalContext)
	fellBack("accent_colour", err)
	pulseSeconds, err := client.IntValue(ctx, "pulse_seconds", 0, evalContext)
	fellBack("pulse_seconds", err)
	banner, err := client.ObjectValue(ctx, "banner", map[string]any{"text": "(code default)"}, evalContext)
	fellBack("banner", err)

	return map[string]any{
		"party_mode":    partyMode,
		"headline":      headline,
		"accent_colour": accentColour,
		"pulse_seconds": pulseSeconds,
		"banner":        banner,
	}
}

func tick(ctx context.Context, client *openfeature.Client) {
	body, err := json.Marshal(report{
		ID:       "go",
		Language: "Go",
		SDK:      "github.com/open-feature/go-sdk",
		Provider: "github.com/open-feature/go-sdk-contrib/providers/ofrep",
		Flags:    readFlags(ctx, client),
	})
	if err != nil {
		log.Printf("Could not encode the report: %v", err)
		return
	}
	response, err := wall.Post(wallURL+"/api/report", "application/json", bytes.NewReader(body))
	if err != nil {
		log.Printf("Could not report to the wall: %v", err)
		return
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 {
		detail, _ := io.ReadAll(io.LimitReader(response.Body, 500))
		log.Printf("The wall answered %d: %s", response.StatusCode, detail)
	}
}

func main() {
	intervalMs, err := strconv.Atoi(env("INTERVAL_MS", "2000"))
	if err != nil || intervalMs <= 0 {
		log.Printf("INTERVAL_MS must be a positive whole number, not %q; using 2000", os.Getenv("INTERVAL_MS"))
		intervalMs = 2000
	}
	interval := time.Duration(intervalMs) * time.Millisecond

	provider := ofrep.NewProvider(rosettaURL, ofrep.WithHeader("X-API-Key", environmentKey))
	if err := openfeature.SetProviderAndWait(provider); err != nil {
		log.Fatalf("Could not start the OFREP provider: %v", err)
	}
	client := openfeature.NewClient("wall")

	fmt.Printf("Go tile: reading flags from %s every %dms\n", rosettaURL, intervalMs)
	ctx := context.Background()
	for {
		tick(ctx, client)
		time.Sleep(interval)
	}
}

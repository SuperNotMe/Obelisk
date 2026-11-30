package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"sort"
	"strings"
	"time"

	"obelisk/clients/mygo/internal/creds"
	"obelisk/clients/mygo/internal/t3rpc"
)

func main() {
	var (
		baseURL      = flag.String("url", "", "T3 Code server base URL, e.g. http://127.0.0.1:13773")
		pairingURL   = flag.String("pairing-url", "", "Pairing URL from `t3 pair` (enables DPoP flow; defaults to T3_PAIRING_URL)")
		credential   = flag.String("token", "", "Bootstrap/dev auth credential (defaults to T3CODE_DEV_AUTH_TOKEN)")
		bearerToken  = flag.String("bearer", "", "Pre-exchanged Bearer token (defaults to T3CODE_BEARER_TOKEN)")
		testRenew    = flag.Bool("test-renew", true, "When using -pairing-url, also test /oauth/token DPoP renewal")
		timeout      = flag.Duration("timeout", 60*time.Second, "Overall smoke test timeout")
		pingInterval = flag.Duration("ping-interval", t3rpc.DefaultPingInterval, "Client Ping interval")
		traceFrames  = flag.Bool("trace-frames", false, "Log inbound/outbound RPC frame tags")
		providerID   = flag.String("provider", "devReplay", "Provider instanceId to use")
		approvalMod  = flag.String("approval-model", "approval", "Replay model that triggers a runtime request")
		interruptMod = flag.String("interrupt-model", "bench-stream", "Replay model that streams long enough to interrupt")
	)
	flag.Parse()

	pairRaw := strings.TrimSpace(*pairingURL)
	if pairRaw == "" {
		pairRaw = strings.TrimSpace(os.Getenv("T3_PAIRING_URL"))
	}

	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()

	opts := t3rpc.ClientOptions{
		PingInterval: *pingInterval,
	}
	if *traceFrames {
		opts.OnRawFrame = func(direction string, payload []byte) {
			var envelope struct {
				Tag       string          `json:"_tag"`
				ID        t3rpc.RequestID `json:"id"`
				RequestID t3rpc.RequestID `json:"requestId"`
				Method    string          `json:"tag"`
			}
			if err := json.Unmarshal(payload, &envelope); err == nil {
				fmt.Printf("[frame %s] _tag=%s id=%s reqId=%s method=%s bytes=%d\n",
					direction, envelope.Tag, envelope.ID, envelope.RequestID, envelope.Method, len(payload))
			}
		}
	}

	var (
		targetURL string
		authCfg   t3rpc.AuthConfig
		dpopKey   *t3rpc.DPoPKey
		dpopToken t3rpc.TokenResult
	)

	if pairRaw != "" {
		parsed, err := t3rpc.ParsePairingURL(pairRaw)
		if err != nil {
			log.Fatalf("parse -pairing-url failed: %v", err)
		}
		targetURL = parsed.BaseURL
		if strings.TrimSpace(*baseURL) != "" {
			targetURL = strings.TrimSpace(*baseURL)
		}
		dpopKey, err = t3rpc.GenerateDPoPKey()
		if err != nil {
			log.Fatalf("generate DPoP key failed: %v", err)
		}
		fmt.Printf("0. Exchanging pairing link with DPoP against %s...\n", targetURL)
		authClient := t3rpc.AuthClient{BaseURL: targetURL, Key: dpopKey}
		dpopToken, err = authClient.ExchangePairing(ctx, parsed.Credential, "t3smoke-go-dpop")
		if err != nil {
			log.Fatalf("DPoP pairing exchange failed: %v", err)
		}
		fmt.Printf("   DPoP token issued: tokenType=%s renewable=%v expiresIn=%ds expiresAt=%s\n",
			dpopToken.TokenType,
			dpopToken.Renewable,
			dpopToken.ExpiresIn,
			dpopToken.ExpiresAt.Format(time.RFC3339),
		)
		if credFile := strings.TrimSpace(os.Getenv(creds.EnvCredFile)); credFile != "" {
			jwkBytes, err := dpopKey.MarshalJWK()
			if err != nil {
				log.Fatalf("marshal DPoP JWK failed: %v", err)
			}
			store := creds.NewDefaultStore()
			if err := store.Save(creds.Credentials{
				BaseURL:     targetURL,
				AccessToken: dpopToken.AccessToken,
				ExpiresAt:   dpopToken.ExpiresAt,
				Renewable:   dpopToken.Renewable,
				DPoPKeyJWK:  jwkBytes,
			}); err != nil {
				log.Fatalf("save credentials failed: %v", err)
			}
			loaded, err := store.Load()
			if err != nil {
				log.Fatalf("reload credentials failed: %v", err)
			}
			reloadedKey, err := t3rpc.ParseDPoPKeyJWK(loaded.DPoPKeyJWK)
			if err != nil {
				log.Fatalf("parse reloaded DPoP JWK failed: %v", err)
			}
			dpopKey = reloadedKey
			dpopToken.AccessToken = loaded.AccessToken
			fmt.Printf("   credentials persisted & reloaded via %s (renewable=%v)\n", creds.EnvCredFile, loaded.Renewable)
		}
		authCfg = t3rpc.AuthConfig{
			BaseURL:     targetURL,
			AccessToken: dpopToken.AccessToken,
			DPoPKey:     dpopKey,
			ClientLabel: "t3smoke-go-dpop",
		}
	} else {
		targetURL = strings.TrimSpace(*baseURL)
		if targetURL == "" {
			log.Fatal("missing required -url flag (or -pairing-url)")
		}
		cred := strings.TrimSpace(*credential)
		if cred == "" {
			cred = strings.TrimSpace(os.Getenv("T3CODE_DEV_AUTH_TOKEN"))
		}
		bearer := strings.TrimSpace(*bearerToken)
		if bearer == "" {
			bearer = strings.TrimSpace(os.Getenv("T3CODE_BEARER_TOKEN"))
		}
		if cred == "" && bearer == "" {
			log.Fatal("missing credential: provide -pairing-url, -token / T3CODE_DEV_AUTH_TOKEN, or -bearer / T3CODE_BEARER_TOKEN")
		}
		authCfg = t3rpc.AuthConfig{
			BaseURL:     targetURL,
			Credential:  cred,
			BearerToken: bearer,
			ClientLabel: "t3smoke-go",
		}
	}

	fmt.Printf("1. Dialing %s...\n", targetURL)
	client, err := t3rpc.Dial(ctx, authCfg, opts)
	if err != nil {
		log.Fatalf("dial failed: %v", err)
	}
	defer func() {
		fmt.Println("7. Closing connection...")
		if closeErr := client.Close(); closeErr != nil {
			log.Printf("close error: %v", closeErr)
		}
		fmt.Println("   Connection closed cleanly.")
	}()

	probe, err := client.Probe(ctx)
	if err != nil {
		log.Fatalf("server.probe failed: %v", err)
	}
	fmt.Printf("   server.probe ok: serverTime=%s\n", probe.ServerTime)

	configStream, err := client.SubscribeServerConfig(ctx)
	if err != nil {
		log.Fatalf("subscribeServerConfig failed: %v", err)
	}
	defer configStream.Close()

	firstCfg, replayReady, err := waitForServerConfig(ctx, configStream, *providerID)
	if err != nil {
		log.Fatalf("waitForServerConfig failed: %v", err)
	}
	fmt.Printf("   subscribeServerConfig first snapshot: env=%s version=%s protocol=%d providers=%d replayReady=%v\n",
		firstCfg.Environment.Label,
		firstCfg.Environment.ServerVersion,
		firstCfg.Environment.OrchestrationProtocolVersion,
		len(firstCfg.Providers),
		replayReady,
	)

	if !replayReady {
		fmt.Printf("   Waiting for provider %q to become ready...\n", *providerID)
		if err := waitForProviderReady(ctx, configStream, *providerID); err != nil {
			log.Fatalf("provider %q did not become ready: %v", *providerID, err)
		}
		fmt.Printf("   Provider %q is ready.\n", *providerID)
	}

	fmt.Println("2. Subscribing to orchestration.subscribeShell...")
	shellStream, err := client.SubscribeShell(ctx, t3rpc.SubscribeShellInput{})
	if err != nil {
		log.Fatalf("subscribeShell failed: %v", err)
	}
	defer shellStream.Close()

	shellSnapshot, err := waitForShellSnapshot(ctx, shellStream)
	if err != nil {
		log.Fatalf("waitForShellSnapshot failed: %v", err)
	}
	fmt.Printf("   shell snapshot: sequence=%d projects=%d threads=%d archivedThreads=%d\n",
		shellSnapshot.SnapshotSequence,
		len(shellSnapshot.Projects),
		len(shellSnapshot.Threads),
		len(shellSnapshot.ArchivedThreads),
	)

	projectID := ""
	if len(shellSnapshot.Projects) > 0 {
		projectID = shellSnapshot.Projects[0].ID
		fmt.Printf("   Using existing project: id=%s title=%q\n", projectID, shellSnapshot.Projects[0].Title)
	} else {
		scratch, err := client.EnsureScratchProject(ctx)
		if err != nil {
			log.Fatalf("projects.ensureScratch failed: %v", err)
		}
		projectID = scratch.ProjectID
		fmt.Printf("   No projects in empty db; ensured scratch project: id=%s\n", projectID)
	}

	threadID := "smoke-thread-" + randHex(6)
	fmt.Printf("3. Creating thread %s with provider=%s model=%s...\n", threadID, *providerID, *approvalMod)
	createRes, err := client.DispatchCommand(ctx, t3rpc.ThreadCreateCommand{
		Type:           t3rpc.CommandThreadCreate,
		CreatedBy:      "user",
		CreationSource: "web",
		CommandID:      "cmd-" + randHex(8),
		ThreadID:       threadID,
		ProjectID:      projectID,
		Title:          "Go RPC Smoke Test",
		ModelSelection: t3rpc.ModelSelection{
			InstanceID: *providerID,
			Model:      *approvalMod,
		},
		RuntimeMode:     "approval-required",
		InteractionMode: "default",
		Branch:          nil,
		WorktreePath:    nil,
	})
	if err != nil {
		log.Fatalf("thread.create failed: %v", err)
	}
	fmt.Printf("   thread.create ok: sequence=%d\n", createRes.Sequence)

	fmt.Printf("4. Subscribing to orchestration.subscribeThread (%s)...\n", threadID)
	threadStream, err := client.SubscribeThread(ctx, t3rpc.SubscribeThreadInput{
		ThreadID: threadID,
	})
	if err != nil {
		log.Fatalf("subscribeThread failed: %v", err)
	}
	defer threadStream.Close()

	if err := waitForThreadSnapshot(ctx, threadStream); err != nil {
		log.Fatalf("waitForThreadSnapshot failed: %v", err)
	}

	msgRes, err := client.DispatchCommand(ctx, t3rpc.MessageDispatchCommand{
		Type:           t3rpc.CommandMessageDispatch,
		CreatedBy:      "user",
		CreationSource: "web",
		CommandID:      "cmd-" + randHex(8),
		ThreadID:       threadID,
		MessageID:      "msg-" + randHex(8),
		Text:           "Run approval smoke scenario.",
		Attachments:    []json.RawMessage{},
		DeliveryIntent: t3rpc.DeliveryIntentAuto,
		DispatchMode:   t3rpc.MessageDispatchMode{Type: t3rpc.DispatchModeStartImmediately},
	})
	if err != nil {
		log.Fatalf("message.dispatch (approval) failed: %v", err)
	}
	fmt.Printf("   message.dispatch ok: sequence=%d\n", msgRes.Sequence)

	fmt.Println("5. Observing thread events and responding to runtime request...")
	eventCounts := make(map[string]int)
	respondedRequests := make(map[string]bool)
	firstRunID, firstRunStatus, err := driveApprovalTurn(ctx, client, threadStream, threadID, eventCounts, respondedRequests)
	if err != nil {
		log.Fatalf("approval turn failed: %v", err)
	}
	fmt.Printf("   approval turn finished: runId=%s status=%s respondedRequests=%d\n",
		firstRunID, firstRunStatus, len(respondedRequests))
	printEventSummary("   event types (turn 1)", eventCounts)

	fmt.Printf("6. Testing thread.stop with model=%s...\n", *interruptMod)
	interruptMsgRes, err := client.DispatchCommand(ctx, t3rpc.MessageDispatchCommand{
		Type:           t3rpc.CommandMessageDispatch,
		CreatedBy:      "user",
		CreationSource: "web",
		CommandID:      "cmd-" + randHex(8),
		ThreadID:       threadID,
		MessageID:      "msg-" + randHex(8),
		Text:           "Run long streaming scenario for stop test.",
		Attachments:    []json.RawMessage{},
		ModelSelection: &t3rpc.ModelSelection{
			InstanceID: *providerID,
			Model:      *interruptMod,
		},
		DeliveryIntent: t3rpc.DeliveryIntentAuto,
		DispatchMode:   t3rpc.MessageDispatchMode{Type: t3rpc.DispatchModeStartImmediately},
	})
	if err != nil {
		log.Fatalf("message.dispatch (stop) failed: %v", err)
	}
	fmt.Printf("   message.dispatch (stop turn) ok: sequence=%d\n", interruptMsgRes.Sequence)

	secondRunID, secondRunStatus, err := driveInterruptTurn(ctx, client, threadStream, threadID, firstRunID, eventCounts)
	if err != nil {
		log.Fatalf("stop turn failed: %v", err)
	}
	fmt.Printf("   stop turn finished: runId=%s status=%s\n", secondRunID, secondRunStatus)
	printEventSummary("   event types (cumulative)", eventCounts)

	if err := threadStream.Close(); err != nil {
		log.Printf("threadStream.Close warning: %v", err)
	}
	if err := shellStream.Close(); err != nil {
		log.Printf("shellStream.Close warning: %v", err)
	}
	if err := configStream.Close(); err != nil {
		log.Printf("configStream.Close warning: %v", err)
	}

	if dpopKey != nil && *testRenew {
		fmt.Println("6b. Testing DPoP access token renewal...")
		if !dpopToken.Renewable {
			log.Fatalf("DPoP token is not renewable (missing rnw: 1); use a `t3 pair` link, not the startup bootstrap link")
		}
		renewed, err := (t3rpc.AuthClient{BaseURL: targetURL, Key: dpopKey}).Renew(ctx, dpopToken.AccessToken)
		if err != nil {
			log.Fatalf("DPoP renewal failed: %v", err)
		}
		changed := renewed.AccessToken != dpopToken.AccessToken
		fmt.Printf("   DPoP renewal ok: tokenType=%s renewable=%v expiresIn=%ds expiresAt=%s rotated=%v\n",
			renewed.TokenType,
			renewed.Renewable,
			renewed.ExpiresIn,
			renewed.ExpiresAt.Format(time.RFC3339),
			changed,
		)
		renewedClient, err := t3rpc.Dial(ctx, t3rpc.AuthConfig{
			BaseURL:     targetURL,
			AccessToken: renewed.AccessToken,
			DPoPKey:     dpopKey,
			ClientLabel: "t3smoke-go-dpop-renewed",
		}, opts)
		if err != nil {
			log.Fatalf("dial with renewed DPoP token failed: %v", err)
		}
		renewedProbe, err := renewedClient.Probe(ctx)
		_ = renewedClient.Close()
		if err != nil {
			log.Fatalf("probe with renewed DPoP token failed: %v", err)
		}
		fmt.Printf("   renewed DPoP connection server.probe ok: serverTime=%s\n", renewedProbe.ServerTime)
	}
}

func waitForServerConfig(
	ctx context.Context,
	stream *t3rpc.TypedStream[t3rpc.ServerConfigStreamEvent],
	providerID string,
) (*t3rpc.ServerConfig, bool, error) {
	for {
		ev, err := stream.Next(ctx)
		if err != nil {
			return nil, false, err
		}
		if ev.Type == "snapshot" && ev.Config != nil {
			return ev.Config, isProviderReady(ev.Config.Providers, providerID), nil
		}
	}
}

func waitForProviderReady(
	ctx context.Context,
	stream *t3rpc.TypedStream[t3rpc.ServerConfigStreamEvent],
	providerID string,
) error {
	waitCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	for {
		ev, err := stream.Next(waitCtx)
		if err != nil {
			return err
		}
		switch ev.Type {
		case "snapshot":
			if ev.Config != nil && isProviderReady(ev.Config.Providers, providerID) {
				return nil
			}
		case "providerStatuses", "providerStatusDeltas":
			var p t3rpc.ProviderStatusesPayload
			if err := json.Unmarshal(ev.Payload, &p); err == nil && isProviderReady(p.Providers, providerID) {
				return nil
			}
		}
	}
}

func isProviderReady(providers []t3rpc.ServerProvider, instanceID string) bool {
	for _, p := range providers {
		if p.InstanceID == instanceID && p.Enabled && p.Installed && p.Status == "ready" {
			return true
		}
	}
	return false
}

func waitForShellSnapshot(
	ctx context.Context,
	stream *t3rpc.TypedStream[t3rpc.ShellStreamItem],
) (*t3rpc.ShellSnapshot, error) {
	for {
		item, err := stream.Next(ctx)
		if err != nil {
			return nil, err
		}
		if item.Kind == "snapshot" && item.Snapshot != nil {
			return item.Snapshot, nil
		}
	}
}

func waitForThreadSnapshot(
	ctx context.Context,
	stream *t3rpc.TypedStream[t3rpc.ThreadStreamItem],
) error {
	for {
		item, err := stream.Next(ctx)
		if err != nil {
			return err
		}
		if item.Kind == "snapshot" {
			fmt.Printf("   thread snapshot received: snapshotSequence=%d\n", item.SnapshotSequence)
			return nil
		}
	}
}

func driveApprovalTurn(
	ctx context.Context,
	client *t3rpc.Client,
	stream *t3rpc.TypedStream[t3rpc.ThreadStreamItem],
	threadID string,
	eventCounts map[string]int,
	responded map[string]bool,
) (string, string, error) {
	turnCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()

	var runID string
	for {
		item, err := stream.Next(turnCtx)
		if err != nil {
			return runID, "", err
		}
		if item.Kind != "event" || item.Event == nil {
			continue
		}
		eventCounts[item.Event.Type]++
		switch item.Event.Type {
		case "runtime-request.updated":
			var req t3rpc.RuntimeRequest
			if err := json.Unmarshal(item.Event.Payload, &req); err != nil {
				return runID, "", fmt.Errorf("decode runtime-request.updated: %w", err)
			}
			if req.Status == "pending" && !responded[req.ID] {
				fmt.Printf("   runtime request received: id=%s kind=%s -> responding accept\n", req.ID, req.Kind)
				res, err := client.DispatchCommand(turnCtx, t3rpc.RuntimeRequestRespondCommand{
					Type:      t3rpc.CommandRuntimeRequestRespond,
					CommandID: "cmd-" + randHex(8),
					ThreadID:  threadID,
					RequestID: req.ID,
					Decision:  "accept",
				})
				if err != nil {
					return runID, "", fmt.Errorf("runtime-request.respond failed: %w", err)
				}
				responded[req.ID] = true
				fmt.Printf("   runtime-request.respond ok: sequence=%d\n", res.Sequence)
			}
		case "run.created", "run.updated":
			var run t3rpc.RunSummary
			if err := json.Unmarshal(item.Event.Payload, &run); err != nil {
				return runID, "", fmt.Errorf("decode run event: %w", err)
			}
			if runID == "" {
				runID = run.ID
			}
			if run.ID == runID && isTerminalRunStatus(run.Status) {
				return run.ID, run.Status, nil
			}
		}
	}
}

func driveInterruptTurn(
	ctx context.Context,
	client *t3rpc.Client,
	stream *t3rpc.TypedStream[t3rpc.ThreadStreamItem],
	threadID string,
	previousRunID string,
	eventCounts map[string]int,
) (string, string, error) {
	turnCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()

	var runID string
	interruptSent := false
	for {
		item, err := stream.Next(turnCtx)
		if err != nil {
			return runID, "", err
		}
		if item.Kind != "event" || item.Event == nil {
			continue
		}
		eventCounts[item.Event.Type]++
		if item.Event.Type != "run.created" && item.Event.Type != "run.updated" {
			continue
		}
		var run t3rpc.RunSummary
		if err := json.Unmarshal(item.Event.Payload, &run); err != nil {
			return runID, "", fmt.Errorf("decode run event: %w", err)
		}
		if run.ID == previousRunID {
			continue
		}
		if runID == "" {
			runID = run.ID
		}
		if run.ID != runID {
			continue
		}
		if !interruptSent && (run.Status == "starting" || run.Status == "running") {
			fmt.Printf("   run %s is %s -> dispatching thread.stop\n", run.ID, run.Status)
			res, err := client.DispatchCommand(turnCtx, t3rpc.ThreadStopCommand{
				Type:      t3rpc.CommandThreadStop,
				CommandID: "cmd-" + randHex(8),
				ThreadID:  threadID,
			})
			if err != nil {
				return runID, "", fmt.Errorf("thread.stop failed: %w", err)
			}
			interruptSent = true
			fmt.Printf("   thread.stop ok: sequence=%d\n", res.Sequence)
		}
		if isTerminalRunStatus(run.Status) {
			return run.ID, run.Status, nil
		}
	}
}

func isTerminalRunStatus(status string) bool {
	switch status {
	case "completed", "interrupted", "failed", "cancelled", "rolled_back":
		return true
	default:
		return false
	}
}

func printEventSummary(prefix string, counts map[string]int) {
	keys := make([]string, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s=%d", k, counts[k]))
	}
	fmt.Printf("%s: %s\n", prefix, strings.Join(parts, ", "))
}

func randHex(nBytes int) string {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		log.Fatalf("rand.Read failed: %v", err)
	}
	return hex.EncodeToString(buf)
}

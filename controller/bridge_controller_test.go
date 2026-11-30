package controller

import (
	"bytes"
	"io"
	"metaid-market-service/conf"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestBridgeProxyForwardsPublicEndpointsAndBlocksAdmin(t *testing.T) {
	gin.SetMode(gin.TestMode)
	bridgeWriteLimiter.reset()

	var gotPath string
	var gotQuery string
	var gotMethod string
	var gotBodyLen int
	var gotRealIP string
	upstreamCalls := 0

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls++
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		gotMethod = r.Method
		gotRealIP = r.Header.Get("X-Real-IP")
		body, _ := io.ReadAll(r.Body)
		gotBodyLen = len(body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"code":0,"message":"ok","data":{"ok":true}}`))
	}))
	defer upstream.Close()

	prev := conf.BridgeServiceUrl
	conf.BridgeServiceUrl = upstream.URL
	defer func() { conf.BridgeServiceUrl = prev }()

	r := gin.New()
	v1 := r.Group("/api/v1")
	RegisterBridgeRoutes(v1)

	// 1. GET /api/v1/bridge/feeQuote forwards path + query
	req := httptest.NewRequest(http.MethodGet, "/api/v1/bridge/feeQuote?network=BTC&direction=mint&btcFeeRate=5", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if gotPath != "/feeQuote" || gotQuery != "network=BTC&direction=mint&btcFeeRate=5" || gotMethod != http.MethodGet {
		t.Fatalf("unexpected upstream request: %s %s?%s", gotMethod, gotPath, gotQuery)
	}
	if gotRealIP == "" {
		t.Fatalf("expected X-Real-IP header to be forwarded")
	}

	// 2. POST /api/v1/bridge/submitPrepayOrderRedeemBtc supports >2MB MCP02 payloads
	largeHex := strings.Repeat("aa", 1500000) // ~3MB
	payload := `{"orderId":"ord-1","rawTx":"` + largeHex + `"}`
	req2 := httptest.NewRequest(http.MethodPost, "/api/v1/bridge/submitPrepayOrderRedeemBtc", bytes.NewBufferString(payload))
	req2.Header.Set("Content-Type", "application/json")
	w2 := httptest.NewRecorder()
	r.ServeHTTP(w2, req2)
	if w2.Code != http.StatusOK {
		t.Fatalf("expected 200 for 3MB redeem payload, got %d: %s", w2.Code, w2.Body.String())
	}
	if gotPath != "/submitPrepayOrderRedeemBtc" || gotBodyLen != len(payload) {
		t.Fatalf("unexpected submit proxy result: path=%s bodyLen=%d want=%d", gotPath, gotBodyLen, len(payload))
	}

	// 3. Admin and ops endpoints MUST NEVER be proxied (404, 0 upstream calls)
	callsBefore := upstreamCalls
	for _, forbidden := range []string{
		"/api/v1/bridge/admin/info",
		"/api/v1/bridge/admin/updateConfig",
		"/api/v1/bridge/ops/health-summary",
	} {
		reqForbidden := httptest.NewRequest(http.MethodGet, forbidden, nil)
		wForbidden := httptest.NewRecorder()
		r.ServeHTTP(wForbidden, reqForbidden)
		if wForbidden.Code != http.StatusNotFound {
			t.Fatalf("expected 404 for forbidden route %s, got %d", forbidden, wForbidden.Code)
		}
	}
	if upstreamCalls != callsBefore {
		t.Fatalf("forbidden admin/ops routes reached upstream! calls=%d", upstreamCalls-callsBefore)
	}
}

func TestBridgeProxyWriteRateLimit(t *testing.T) {
	gin.SetMode(gin.TestMode)
	bridgeWriteLimiter.reset()

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"code":0,"message":"ok"}`))
	}))
	defer upstream.Close()

	prev := conf.BridgeServiceUrl
	conf.BridgeServiceUrl = upstream.URL
	defer func() { conf.BridgeServiceUrl = prev }()

	r := gin.New()
	RegisterBridgeRoutes(r.Group("/api/v1"))

	for i := 0; i < bridgeWriteRateLimitPerMin; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/bridge/createPrepayOrderMintBtc", strings.NewReader(`{}`))
		req.RemoteAddr = "198.51.100.42:12345"
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("request %d expected 200, got %d", i+1, w.Code)
		}
	}

	reqOver := httptest.NewRequest(http.MethodPost, "/api/v1/bridge/createPrepayOrderMintBtc", strings.NewReader(`{}`))
	reqOver.RemoteAddr = "198.51.100.42:12345"
	wOver := httptest.NewRecorder()
	r.ServeHTTP(wOver, reqOver)
	if wOver.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on rate limit overflow, got %d", wOver.Code)
	}
}

func TestOrderbookMbtcConfigSwitch(t *testing.T) {
	prevID := conf.MbtcTokenID
	prevCH := conf.MbtcCodeHash
	defer func() {
		conf.MbtcTokenID = prevID
		conf.MbtcCodeHash = prevCH
	}()

	conf.MbtcCodeHash = "c9cc7bbd1010b44873959a8b1a2bcedeb62302b7"
	conf.MbtcTokenID = "1111222233334444555566667777888899990000"

	cfg := conf.DefaultOrderbookConfig()
	if len(cfg.QuoteTokens) < 2 || cfg.QuoteTokens[0] != "c9cc7bbd1010b44873959a8b1a2bcedeb62302b7:1111222233334444555566667777888899990000" {
		t.Fatalf("expected MBTC as #1 quote token, got %+v", cfg.QuoteTokens)
	}
	if len(cfg.PresetPairs) != 3 {
		t.Fatalf("expected 3 preset pairs, got %d", len(cfg.PresetPairs))
	}
	if cfg.PresetPairs[1].Symbol != "MBTC" || cfg.PresetPairs[2].QuoteSymbol != "MBTC" {
		t.Fatalf("expected MBTC/SPACE and METAID/MBTC presets, got %+v", cfg.PresetPairs)
	}
}

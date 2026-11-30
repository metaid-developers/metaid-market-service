package controller

import (
	"bytes"
	"io"
	"metaid-market-service/conf"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

const (
	// MCP02 redeem submissions carry rawTx + txHexList ancestor proofs, which can exceed 2MB.
	bridgeMaxRequestBodyBytes  = 50 << 20 // 50 MiB
	bridgeMaxResponseBodyBytes = 8 << 20  // 8 MiB
	bridgeWriteRateLimitPerMin = 30
)

type bridgeRateBucket struct {
	mu       sync.Mutex
	requests map[string][]time.Time
}

var bridgeWriteLimiter = &bridgeRateBucket{
	requests: make(map[string][]time.Time),
}

func (b *bridgeRateBucket) allow(ip string, limit int, window time.Duration) bool {
	now := time.Now()
	cutoff := now.Add(-window)
	b.mu.Lock()
	defer b.mu.Unlock()
	list := b.requests[ip]
	kept := list[:0]
	for _, ts := range list {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= limit {
		b.requests[ip] = kept
		return false
	}
	b.requests[ip] = append(kept, now)
	return true
}

func (b *bridgeRateBucket) reset() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.requests = make(map[string][]time.Time)
}

var bridgeHTTPClient = &http.Client{
	Timeout: 90 * time.Second,
}

func resolveBridgeBaseURL(c *gin.Context) string {
	netParam := strings.ToLower(strings.TrimSpace(c.Query("bridgeNet")))
	if netParam == "" {
		netParam = strings.ToLower(strings.TrimSpace(c.GetHeader("X-Bridge-Net")))
	}
	if netParam == "testnet" && strings.TrimSpace(conf.BridgeTestnetServiceUrl) != "" {
		return strings.TrimRight(strings.TrimSpace(conf.BridgeTestnetServiceUrl), "/")
	}
	base := strings.TrimRight(strings.TrimSpace(conf.BridgeServiceUrl), "/")
	if base == "" {
		base = "http://127.0.0.1:40832"
	}
	return base
}

func proxyBridgeService(c *gin.Context, upstreamPath string, isWrite bool) {
	if isWrite && !bridgeWriteLimiter.allow(c.ClientIP(), bridgeWriteRateLimitPerMin, time.Minute) {
		c.JSON(http.StatusTooManyRequests, gin.H{
			"code":    429,
			"message": "bridge rate limit exceeded, please retry shortly",
		})
		return
	}

	targetURL := resolveBridgeBaseURL(c) + upstreamPath
	if rawQuery := c.Request.URL.RawQuery; rawQuery != "" {
		targetURL += "?" + rawQuery
	}

	var bodyReader io.Reader
	if c.Request.Body != nil && c.Request.Method != http.MethodGet {
		bodyBytes, err := io.ReadAll(io.LimitReader(c.Request.Body, bridgeMaxRequestBodyBytes+1))
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"code": 400, "message": "failed to read bridge request body"})
			return
		}
		if len(bodyBytes) > bridgeMaxRequestBodyBytes {
			c.JSON(http.StatusRequestEntityTooLarge, gin.H{"code": 413, "message": "bridge request payload exceeds 50MB limit"})
			return
		}
		bodyReader = bytes.NewReader(bodyBytes)
	}

	req, err := http.NewRequestWithContext(c.Request.Context(), c.Request.Method, targetURL, bodyReader)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"code": 500, "message": "failed to build upstream bridge request"})
		return
	}
	if ct := c.GetHeader("Content-Type"); ct != "" {
		req.Header.Set("Content-Type", ct)
	} else {
		req.Header.Set("Content-Type", "application/json")
	}
	if clientIP := c.ClientIP(); clientIP != "" {
		req.Header.Set("X-Real-IP", clientIP)
		req.Header.Set("X-Forwarded-For", clientIP)
	}

	resp, err := bridgeHTTPClient.Do(req)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{
			"code":    502,
			"message": "bridge-service unavailable: " + err.Error(),
		})
		return
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, bridgeMaxResponseBodyBytes))
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"code": 502, "message": "failed to read bridge-service response"})
		return
	}
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/json; charset=utf-8"
	}
	c.Data(resp.StatusCode, contentType, respBytes)
}

func bridgeReadHandler(upstreamPath string) gin.HandlerFunc {
	return func(c *gin.Context) {
		proxyBridgeService(c, upstreamPath, false)
	}
}

func bridgeWriteHandler(upstreamPath string) gin.HandlerFunc {
	return func(c *gin.Context) {
		proxyBridgeService(c, upstreamPath, true)
	}
}

// RegisterBridgeRoutes registers ONLY explicit public bridge endpoints under /api/v1/bridge/*.
// Admin (/admin/*) and internal ops (/ops/*) endpoints on bridge-server are intentionally NEVER exposed here.
func RegisterBridgeRoutes(v1 *gin.RouterGroup) {
	b := v1.Group("/bridge")

	// Public read endpoints
	b.GET("/health", bridgeReadHandler("/health"))
	b.GET("/assetList", bridgeReadHandler("/assetList"))
	b.GET("/feeQuote", bridgeReadHandler("/feeQuote"))
	b.GET("/orderStatus", bridgeReadHandler("/orderStatus"))
	b.GET("/deployInfoByOriginTokenId", bridgeReadHandler("/deployInfoByOriginTokenId"))
	b.GET("/transactions", bridgeReadHandler("/transactions"))
	b.GET("/queryTransactionsByAddress", bridgeReadHandler("/queryTransactionsByAddress"))
	b.GET("/transactionsBtcMintFailed", bridgeReadHandler("/transactionsBtcMintFailed"))

	// Public helper read endpoints (fee rates, BTC UTXOs, MRC20 balances/UTXOs/shovels)
	b.GET("/fee/recommended", bridgeReadHandler("/fee/recommended"))
	b.GET("/btc/fee/recommended", bridgeReadHandler("/btc/fee/recommended"))
	b.GET("/btc/address/utxo", bridgeReadHandler("/btc/address/utxo"))
	b.GET("/mrc20/tick/info", bridgeReadHandler("/mrc20/tick/info"))
	b.GET("/mrc20/address/utxo", bridgeReadHandler("/mrc20/address/utxo"))
	b.GET("/mrc20/address/balance-list", bridgeReadHandler("/mrc20/address/balance-list"))
	b.GET("/mrc20/address/shovel", bridgeReadHandler("/mrc20/address/shovel"))

	// Public write endpoints (rate-limited, 50MB payload support for MCP02 ancestor proofs)
	b.POST("/createPrepayOrderMintBtc", bridgeWriteHandler("/createPrepayOrderMintBtc"))
	b.POST("/submitPrepayOrderMintBtc", bridgeWriteHandler("/submitPrepayOrderMintBtc"))
	b.POST("/createPrepayOrderMintMrc20", bridgeWriteHandler("/createPrepayOrderMintMrc20"))
	b.POST("/submitPrepayOrderMintMrc20", bridgeWriteHandler("/submitPrepayOrderMintMrc20"))
	b.POST("/createPrepayOrderRedeemBtc", bridgeWriteHandler("/createPrepayOrderRedeemBtc"))
	b.POST("/submitPrepayOrderRedeemBtc", bridgeWriteHandler("/submitPrepayOrderRedeemBtc"))
	b.POST("/createPrepayOrderRedeemMrc20", bridgeWriteHandler("/createPrepayOrderRedeemMrc20"))
	b.POST("/submitPrepayOrderRedeemMrc20", bridgeWriteHandler("/submitPrepayOrderRedeemMrc20"))
}

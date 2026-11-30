package controller

import (
	"fmt"
	"metaid-market-service/conf"
	"metaid-market-service/controller/auth"
	_ "metaid-market-service/docs"
	"net/http"

	"github.com/gin-gonic/gin"
	swaggerFiles "github.com/swaggo/files"
	ginSwagger "github.com/swaggo/gin-swagger"
)

func Run() {
	//err := middleware.InitClient()
	//if err != nil {
	//	panic(err)
	//}
	//fmt.Println("Redis connect success for ip rate.")

	router := gin.Default()
	router.Use(Cors())
	router.Use(RequestProtection())
	router.Use(Logger())
	//router.Use(middleware.ResponseTime())

	//limiter := middleware.NewIPRateLimiter(100*time.Millisecond, 1000*1000*1000*1000)
	//router.Use(middleware.IPRateLimitMiddleware(limiter))

	v1 := router.Group("/api/v1")
	{
		v1.POST("/auth/challenge", AuthChallenge)
		v1.POST("/auth/login", AuthLogin)
		v1.POST("/auth/logout", AuthLogout)
		v1.POST("/auth/test", auth.AuthSignMiddleware(), TestAuth)

		v1.POST("/market/order/push/batch", auth.AuthSignMiddleware(), BatchPushMarketOrder)
		v1.POST("/market/order/psbt/batch", auth.AuthSignMiddleware(), BatchFetchOrderPsbt)
		v1.POST("/market/order/take/batch", auth.AuthSignMiddleware(), BatchTakeMarketOrder)

		v1.POST("/market/order/push", auth.AuthSignMiddleware(), PushMarketOrder)
		v1.GET("/market/order/psbt", auth.AuthSignMiddleware(), FetchOrderPsbt)
		v1.POST("/market/order/take", auth.AuthSignMiddleware(), TakeMarketOrder)
		v1.POST("/market/order/cancel", auth.AuthSignMiddleware(), CancelMarketOrder)

		v1.GET("/market/orders", FetchMarketOrders)
		v1.GET("/market/order/detail", FetchMarketOneOrder)

		v1.GET("/market/address/assets", auth.AuthSignMiddleware(), FetchAddressAssetList)
		v1.GET("/market/asset/detail", FetchAssetDetail)

		v1.POST("/market/mrc20/order/push", auth.AuthSignMiddleware(), PushMarketMrc20Order)
		v1.GET("/market/mrc20/order/psbt", auth.AuthSignMiddleware(), FetchMrc20OrderPsbt)
		v1.POST("/market/mrc20/order/take", auth.AuthSignMiddleware(), TakeMarketMrc20Order)
		v1.POST("/market/mrc20/order/cancel", auth.AuthSignMiddleware(), CancelMarketMrc20Order)

		v1.GET("/market/mrc20/orders", FetchMarketMrc20Orders)
		v1.GET("/market/mrc20/order/detail", FetchMarketMrc20OneOrder)

		v1.GET("/market/mrc20/hot-list", FetchMarketMrc20HotList)
		v1.GET("/market/mrc20/newest-list", FetchMarketMrc20NewestList)

		v1.POST("/inscribe/mrc20/mint/pre", auth.AuthSignMiddleware(), Mrc20MintPre)
		v1.POST("/inscribe/mrc20/mint/commit", auth.AuthSignMiddleware(), Mrc20MintCommit)
		v1.POST("/inscribe/mrc20/transfer/pre", auth.AuthSignMiddleware(), Mrc20TransferPre)
		v1.POST("/inscribe/mrc20/transfer/commit", auth.AuthSignMiddleware(), Mrc20TransferCommit)
		//v1.POST("/inscribe/mrc20/deploy/commit", auth.AuthSignMiddleware(), Mrc20Deploy)
		v1.POST("/inscribe/mrc20/deploy/pre", auth.AuthSignMiddleware(), Mrc20DeployPre)
		v1.POST("/inscribe/mrc20/deploy/commit", auth.AuthSignMiddleware(), Mrc20DeployCommit)
		v1.GET("/inscribe/mrc20/orders", FetchMrc20OpOrders)

		v1.POST("/id-coins/deploy/pre", auth.AuthSignMiddleware(), BuildIdCoinsPre)
		v1.POST("/id-coins/deploy/commit", auth.AuthSignMiddleware(), BuildIdCoinsCommit)
		v1.POST("/id-coins/mint/pre", auth.AuthSignMiddleware(), IdCoinsMintPre)
		v1.POST("/id-coins/mint/commit", auth.AuthSignMiddleware(), IdCoinsMintCommit)
		v1.POST("/id-coins/invalid/refund/pre", auth.AuthSignMiddleware(), RefundIdCoinsInvalidLpPre)
		v1.POST("/id-coins/invalid/refund/commit", auth.AuthSignMiddleware(), RefundIdCoinsInvalidLpCommit)
		v1.POST("/id-coins/redeem/preview", auth.AuthSignMiddleware(), BookOrderTakeMintBidPreview)
		v1.POST("/id-coins/redeem/pre", auth.AuthSignMiddleware(), BookOrderTakeMintBidPre)
		v1.POST("/id-coins/redeem/commit", auth.AuthSignMiddleware(), BookOrderTakeMintBidCommit)
		v1.GET("/id-coins/inscribe/orders", FetchIdCoinsOpOrders)
		v1.GET("/id-coins/address/mint/order", auth.AuthSignMiddleware(), FetchIdCoinsAddressMintOrder)
		v1.GET("/id-coins/coins-list", FetchIdCoinsList)
		v1.GET("/id-coins/coins-info", FetchOneIdCoinsInfo)
		v1.GET("/id-coins/address/coins-info", FetchAddressIdCoinsInfo)
		v1.GET("/id-coins/coins-simple-list", FetchIdCoinsSimpleInfoList)
		v1.GET("/id-coins/deploy/check/info", FetchIdCoinsDeployCheckInfo)

		v1.POST("/metaname/register/pre", auth.AuthSignMiddleware(), RegisterMetaNamePre)
		v1.POST("/metaname/register/commit", auth.AuthSignMiddleware(), RegisterMetaNameCommit)
		v1.GET("/metaname/op/orders", FetchAddressMetaNameOrder)

		v1.GET("/common/mrc20/tick/info-list", FetchMrc20TickList)
		v1.GET("/common/mrc20/tick/info", FetchMrc20TickInfo)
		v1.GET("/common/mrc20/address/balance-list", FetchMrc20TickAddressBalances)
		v1.GET("/common/mrc20/address/utxo", FetchMrc20AddressUtxoList)
		v1.GET("/common/mrc20/id-coins/address/utxo", FetchMrc20IdCoinsTickAddressUtxos)
		v1.GET("/common/mrc20/address/shovel", FetchMrc20TickAddressShovels)
		v1.GET("/common/mrc20/tick/holder-list", FetchMrc20Holders)
		v1.GET("/common/mrc20/market/price/info", FetchMrc20TickMarketPrice)
		v1.GET("/common/mrc20/market/price-list", FetchMrc20TickMarketPriceList)
		v1.POST("/common/utxo/check/info", CheckUtxoInfo)
		v1.GET("/common/fee/recommended", FetchFeeRecommended)
		v1.GET("/common/coin/price", FetchCoinPrice)

		v1.GET("/common/tx/raw", FetchRawTx)
		v1.POST("/common/tx/broadcast", auth.AuthSignMiddleware(), BroadcastTx)

		v1.POST("/admin/utxo/colddown", auth.AdminMiddleware(), ColdDownDummyUtxo)
		v1.GET("/admin/blacklist/list", auth.AdminMiddleware(), ListMarketBlacklist)
		v1.POST("/admin/blacklist/upsert", auth.AdminMiddleware(), UpsertMarketBlacklist)
		v1.POST("/admin/blacklist/sweep", auth.AdminMiddleware(), SweepBlockedMarketOrders)

		// MVC AMM Swap (proxied to internal swap-service)
		v1.GET("/swap/pools", SwapListPools)
		v1.GET("/swap/pools/:poolId", SwapGetPool)
		v1.POST("/swap/quote", SwapQuote)
		v1.GET("/swap/positions", SwapPositions)
		v1.GET("/swap/history", SwapHistory)
		v1.GET("/swap/tx/:txid", SwapTxStatus)
		v1.POST("/swap/session/start", SwapSessionStart)
		v1.POST("/swap/session/:id/sign", SwapSessionSign)
		v1.POST("/swap/session/:id/cancel", SwapSessionCancel)

		// MVC Orderbook DEX V2 (non-custodial smart-contract orderbook)
		RegisterOrderbookRoutes(v1)

		// Cross-Chain Bridge (proxied to internal metaid-bridge-server; public allowlisted routes only)
		RegisterBridgeRoutes(v1)
	}

	url := ginSwagger.URL("/swagger/doc.json")
	router.GET("/swagger/*any", ginSwagger.WrapHandler(swaggerFiles.Handler, url))

	_ = router.Run(fmt.Sprintf("0.0.0.0:%s", conf.Port))
}

func Cors() gin.HandlerFunc {
	return func(c *gin.Context) {
		method := c.Request.Method
		//origin := c.Request.Header.Get("Origin")
		//if origin != "" {
		c.Header("Access-Control-Allow-Origin", "*")
		c.Header("Access-Control-Allow-Methods", "POST, GET, OPTIONS, PUT, DELETE")
		c.Header("Access-Control-Allow-Headers", "Content-Type,AccessToken,X-CSRF-Token, Authorization,X-API-KEY,X-Signature,X-Public-Key,X-Nonce,X-Session")
		c.Set("content-type", "application/json")
		//}
		if method == "OPTIONS" {
			c.AbortWithStatus(http.StatusNoContent)
		}
		c.Next()
	}
}

func Logger() gin.HandlerFunc {
	return func(context *gin.Context) {
		//context.JSON(http.StatusUnauthorized, gin.H{"status": "unauthorized"})
		//context.Abort()
		context.Next()
	}
}

func Handle(r *gin.Engine, httpMethods []string, relativePath string, handlers ...gin.HandlerFunc) gin.IRoutes {
	var routes gin.IRoutes
	for _, httpMethod := range httpMethods {
		routes = r.Handle(httpMethod, relativePath, handlers...)
	}
	return routes
}

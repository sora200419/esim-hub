# eSIM Provider API (v2)

This is the API of the upstream eSIM provider you buy eSIMs from. Every order a buyer places on the website, Shopee or Lazada must be bought from this provider.

> **No live sandbox is provided.** Build your integration according to this spec. It does not need to run against a real provider.

## 1. Conventions

| Item | Value |
|---|---|
| Base URL | `https://provider.example.com/openapi` (placeholder) |
| Method | `POST` for every endpoint, JSON body |
| Headers | `Content-Type: application/json;charset=UTF-8`, `Authorization: Bearer <accessToken>` |
| Encoding | UTF-8 |
| Times | UTC, format `yyyy-MM-dd'T'HH:mm:ss'Z'` (e.g. `2025-01-01T13:00:00Z`) |
| Currency | Our account settles in **USD**. `netPrice` is what we pay per eSIM. |
| Rate limits | Per endpoint (QPS) as listed. Over the limit returns code `0429`. |

Every response has this envelope:

```json
{ "code": "0000", "msg": "success", "subCode": "", "subMsg": "", "data": { } }
```

`code = "0000"` means success. On failure, `code` / `msg` carry a public error and `subCode` / `subMsg` the business error of that endpoint.

### Public error codes

| code | Meaning |
|---|---|
| 1003 | Parameter missing, empty, wrong format or out of range |
| 1004 | Pagination error (`pageNum` ≥ 1, `pageSize` ≤ 100) |
| 2000 | Service unavailable, retry later |
| 2001 | No permission for this endpoint |
| 2003 | Token invalid or expired, get a new token |
| 2004 | Token unknown, get a new token |
| 0429 | Too many requests (QPS exceeded) |
| 5000 | Business processing failed, see `subCode` |

## 2. Glossary

| Term | Meaning |
|---|---|
| `DAILY_PACK` | Day pass: a data allowance **per day** (or unlimited) for N days |
| `DATA_PACK` | Data plan: one data allowance for the whole period |
| `AUTO_ACTIVATE` | The eSIM starts counting days the first time it connects, any day within the validity period |
| `ACTIVATE_ON_ORDER` | The start date is fixed when ordering |
| `usagePeriod` | Days the plan can be used once activated |
| `validityPeriod` | Days the eSIM can be installed/activated before it expires unused |
| `periodType` | `0` = 24-hour cycles, `1` = calendar days in the carrier's time zone |
| `productCode` | The provider's unique, unchangeable product id. Needed to order. |
| `orderNo` | The provider's order number |
| `channelOrderNo` | **Our** order number, sent when ordering and echoed back |
| `idempotencyKey` | Unique per create request (UUID v4). Re-send the same key when retrying after a timeout, so no duplicate eSIM is bought. |
| `iccid` | The eSIM card's unique id (19–20 digits) |
| `qrCode` | LPA string (`LPA:1$<server>$<activationCode>`) used to build the install QR code |
| `cardType` | The provider's carrier/card family id (e.g. `K7`). Features differ per card type. |

### Order statuses

`NOTACTIVE` (not activated) · `ACTIVATED` · `INUSE` · `USED` (data used up) · `EXPIRED` · `ABANDON` (cancelled) · `TERMINATION` (terminated)

### Order types

| orderType | Product type + activation |
|---|---|
| `DAILY` | DAILY_PACK + AUTO_ACTIVATE |
| `DAYPASS` | DAILY_PACK + ACTIVATE_ON_ORDER |
| `MULTIPLEMONTHS_AUTO` | DATA_PACK + AUTO_ACTIVATE |
| `MULTIPLEMONTHS` | DATA_PACK + ACTIVATE_ON_ORDER |

## 3. Authentication

### 3.1 Get token — `POST /oauth/token`

| Param | Type | Req | Example |
|---|---|---|---|
| accountId | String | yes | `CHANNEL_001` |
| secret | String | yes | `jzXUuQVIlFwf3peM` |

Response `data`: `{ "accessToken": "756e816e8de648a9826e945f7e872bcf", "expires": 86400 }` (seconds). A token lasts 24 hours. Cache it and only request a new one when it expires or a call returns `2003`.

### 3.2 Refresh token — `POST /oauth/refreshToken`

| Param | Type | Req |
|---|---|---|
| accountId | String | yes |
| accessToken | String | yes |

Extends the same token's life. Response `data` as 3.1.

## 4. Products

### 4.1 List products — `POST /eSIMApi/v2/products/list` (QPS 30)

Paginated list of every product on sale for our account, with our net price. Use it to sync the catalogue; it has no change feed, so poll it.

| Param | Type | Req | Notes |
|---|---|---|---|
| pageNum | int | yes | ≥ 1 |
| pageSize | int | yes | ≤ 100 |
| productType | String | no | `DAILY_PACK` / `DATA_PACK` |
| cardType | String | no | |
| usagePeriod | int | no | |
| periodType | int | no | |
| lang | String | no | `en` (default), `zh-CN`, `ja-JP` |

Response `data`: `{ "total": 570, "list": [ProductInfo] }`

**ProductInfo**

| Field | Type | Example | Notes |
|---|---|---|---|
| productCode | String | `A-0021-ES-AU-T-ab2-7D/60D-20GB` | |
| productName | String | `[eSIM] Thailand 20GB/7 Days (60-Day Validity)` | Display name; you may show your own name |
| productType | String | `DATA_PACK` | |
| countryCodeList | String[] | `["TH"]` | ISO 3166 codes |
| mccList | String[] | `["520"]` | |
| netPrice | Decimal(28,2) | `10.64` | USD, our cost |
| periodType | int | `0` | |
| usagePeriod | int | `7` | |
| validityPeriod | int | `60` | |
| dataLimited | String | `Y` | `Y` = has a total cap (`dataTotal`), `N` = per-day or unlimited |
| dataTotal | int | `20` | When `dataLimited = Y` |
| dataUnit | String | `GB` | |
| highSpeed | String | `1GB` | Day pass: high-speed allowance per day |
| limitSpeed | String | `384Kbps` | Speed after the allowance |
| activeType | String | `AUTO_ACTIVATE` | |
| ruleDesc | String | `1GB high-speed data per day, then reduced speed` | |
| cardType | String | `K7` | |
| lastModifiedTime | String | `2025-08-27T09:00:00Z` | |

`provider-products.json` in this pack is a full response of this endpoint and is the catalogue you must sell.

### 4.2 Product detail — `POST /eSIMApi/v2/products/detail` (QPS 50)

| Param | Type | Req |
|---|---|---|
| productCode | String | yes |
| lang | String | no |

Response `data`: one ProductInfo.

| subCode | Meaning |
|---|---|
| 4001 | Product does not exist |
| 4002 | Product no longer on sale |

### 4.3 Card features — `POST /eSIMApi/v2/card` (QPS 50)

| Param | Type | Req |
|---|---|---|
| cardType | String | yes |

Response `data`: `{ "cardType": "K7", "timeZone": "UTC+8", "renewFlag": true, "supportGetUsage": false, "renewCount": 99 }`

## 5. Orders

### 5.1 Create order — `POST /eSIMApi/v2/order/create`

**Asynchronous.** The response only gives the provider `orderNo`. The eSIM (ICCID, QR code) arrives later on our webhook (§7.2), success or failure. Retry on timeout or unknown error with the **same** `idempotencyKey`. One call buys **one** eSIM.

| Param | Type | Req | Notes |
|---|---|---|---|
| productCode | String | yes | |
| channelOrderNo | String | yes | Our order number, ≤ 100 chars |
| idempotencyKey | String | yes | ≤ 64 chars, UUID v4 recommended |
| startDate | String | no | Only for `ACTIVATE_ON_ORDER`, not earlier than now (UTC) |
| email | String | no | Provider emails the QR code to these addresses |

Request:

```json
{ "productCode": "A-0021-ES-AU-T-ab2-7D/60D-20GB", "channelOrderNo": "SHP-240601ABC-1", "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000" }
```

Response:

```json
{ "code": "0000", "msg": "success", "data": { "orderNo": "PV20251121190119280001" } }
```

| subCode | Meaning |
|---|---|
| 4001 | Product does not exist |
| 4009 | No price configured for this product |
| 4010 | Account balance too low, top up |
| 4013 | Product not visible / not on sale |
| 5000 | Order with this idempotency key still processing |
| 5013 | Account currency not configured |

### 5.2 Find orders — `POST /eSIMApi/v2/order/orders` (QPS 50)

At least one of `orderNo`, `iccid`, `channelOrderNo`.

| Param | Type | Req |
|---|---|---|
| orderNo | String | no |
| iccid | String | no |
| channelOrderNo | String | no |
| lang | String | no |

Response `data`: `{ "list": [OrderInfo] }`. subCode `5032` when all three are empty.

**OrderInfo**

| Field | Type | Example |
|---|---|---|
| orderNo | String | `PV2025112119173234415` |
| channelOrderNo | String | `SHP-240601ABC-1` |
| productCode | String | |
| productName | String | |
| orderType | String | `MULTIPLEMONTHS_AUTO` |
| orderStatus | String | `NOTACTIVE` |
| profileStatus | String | see below |
| activatedStartTime | String | `2025-11-21T11:17:33Z` |
| activatedEndTime | String | `2025-11-28T11:17:32Z` |
| latestActivationTime | String | Last moment it can still be activated |
| createdTime | String | |
| qrCode | String | `LPA:1$rsp.provider.example$98F57097621E451F8649135AC0A03011` |
| cardInfo | Object | `{ "iccid": "89852342714026530002", "imsi": "454179386020002", "msisdn": "852136416970002" }` |

`profileStatus`: `ungenerated`, `failed`, `nodownload` (not installed), `downloaded` (download started), `downloadfail`, `activated`, `disabled`, `deleted`, `unavailable`.

### 5.3 List orders — `POST /eSIMApi/v2/order/list` (QPS 80)

| Param | Type | Req | Notes |
|---|---|---|---|
| pageNum | int | yes | |
| pageSize | int | yes | ≤ 100 |
| orderStatus | String | no | |
| orderTypeList | String[] | no | |
| createdStartTime / createdEndTime | String | no | Both or neither (subCode `5037`) |

Response `data`: `{ "total": 2, "list": [OrderInfo] }`

### 5.4 Data usage — `POST /eSIMApi/v2/order/usage` (QPS 50)

| Param | Type | Req |
|---|---|---|
| orderNo | String | yes |

Response `data` (MB): `{ "dataTotal": "1000", "dataUsage": "100", "dataResidual": "900", "refuelingTotal": "0", "qtaconsumption": "100" }`. Day passes return no `dataTotal` / `dataResidual`.

| subCode | Meaning |
|---|---|
| 5002 | Order does not exist |
| 5005 | This card type cannot report usage |
| 4068 | Usage still being calculated, retry later |

### 5.5 eSIM profile — `POST /eSIMApi/v2/iccid/profile` (QPS 50)

| Param | Type | Req |
|---|---|---|
| iccid | String | yes |

Response `data`: `{ "iccid": "...", "eid": "...", "imsi": "...", "state": "Enabled", "installDevice": "iPhone 16 Pro", "installCount": "1", "installTime": "2025-11-10T14:27:53Z", "updateTime": "..." }`

`state`: `Released` (initial), `Downloaded` (downloading), `Installed`, `Enabled`, `Disabled`, `Deleted`, `Error`, `Unavailable` (revoked).

### 5.6 Terminate plan — `POST /eSIMApi/v2/order/terminate` (QPS 50)

Ends a plan early. Only some card types support it (e.g. `K7`) and only for orders `INUSE` or `USED`.

| Param | Type | Req |
|---|---|---|
| orderNo | String | yes |
| iccid | String | yes |

| subCode | Meaning |
|---|---|
| 6001 | Card type does not support termination |
| 5003 | Order status does not allow termination |
| 5001 | ICCID and order do not match |

### 5.7 Account balance — `POST /eSIMApi/v2/account/balance` (QPS 50)

Response `data`: `{ "currency": "USD", "settlementType": "CASH", "accountList": [{ "type": "BASIC", "status": "ENABLE", "balance": "99954.30" }] }`

## 6. Refunds

**The provider has no refund API.** A refund is requested from the provider's support team by hand, and the provider decides the amount it credits back to our balance. An unused eSIM may be refunded in full; once it has been used, the provider refunds part of the cost or nothing.

Your system therefore has to record, per refunded eSIM, what the provider credited back (possibly 0), separately from what the buyer got back.

## 7. Webhooks (provider → us)

We give the provider one callback URL. It POSTs JSON events to it.

### 7.1 Rules

- Reply within **10 seconds** with exactly `{"code":"0000","msg":"success"}`, even if the event is for an order you cannot find (handle that internally). Anything else is treated as a failure and retried.
- Retries: order creation events every 5 s for up to 2 h; profile and order status events at +30 s, +60 s, +600 s (4 pushes max).
- The same event can arrive more than once. Handling **must be idempotent**.
- Every event is **signed** (§7.5). Reject events whose signature does not match.

### 7.2 Order created — `eventType = 1`

Sent when the eSIM for a create request is issued, or failed.

```json
{
  "code": "0000",
  "msg": "success",
  "timestamp": "2025-11-10T14:26:05Z",
  "sign": "e10adc3949ba59abbe56e057f20f883e",
  "data": {
    "eventType": 1,
    "businessType": "ESIM",
    "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000",
    "orderInfo": {
      "orderNo": "PV20251110111104020001",
      "channelOrderNo": "SHP-240601ABC-1",
      "iccid": "8997250230000111194",
      "qrCode": "LPA:1$rsp.provider.example$7ADBC7BBD32B47438D0BB3F411111DB6",
      "imsi": "260036615121111",
      "msisdn": "837383282",
      "latestActivationTime": "2026-01-09T14:26:03Z",
      "createdTime": "2025-11-10T14:26:04Z",
      "orderType": "MULTIPLEMONTHS_AUTO"
    }
  }
}
```

A failed issue has a non-`0000` top-level `code`, e.g. `5044` (no card available), `4010` (balance too low), `4009`, `4013`, `4000` (provider error).

### 7.3 Profile status changed — `eventType = 4`

```json
{
  "code": "0000", "msg": "success", "timestamp": "...", "sign": "...",
  "data": {
    "eventType": 4,
    "businessType": "ESIM",
    "data": [{
      "iccid": "8997250230000111194",
      "state": "Installed",
      "installDevice": "iPhone 16 Pro",
      "installCount": "1",
      "installTime": "2025-11-12T09:00:00Z",
      "updateTime": "2025-11-12T09:00:01Z",
      "iccidOrderList": ["PV20251110111104020001"]
    }]
  }
}
```

### 7.4 Order status changed — `eventType = 5`

```json
{
  "code": "0000", "msg": "success", "timestamp": "...", "sign": "...",
  "data": {
    "eventType": 5,
    "businessType": "ESIM",
    "data": [{
      "orderNo": "PV20251110111104020001",
      "channelOrderNo": "SHP-240601ABC-1",
      "iccid": "8997250230000111194",
      "orderStatus": "INUSE",
      "statusChangeTime": "2025-11-12T10:30:00Z"
    }]
  }
}
```

### 7.5 Signature

1. Take every field of the body except `sign`, skipping null or empty values.
2. Flatten nested objects with dot paths (`data.orderInfo.iccid`).
3. Build `key + value` strings (no separator) and sort them ascending (ASCII).
4. Join them, then wrap with the secret: `secret + joined + secret`.
5. `sign = md5(...)` as 32-char lowercase hex.

Example: `{ foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: "x" }` → `bar2foo1foo_bar3foobar4` → `md5(secret + "bar2foo1foo_bar3foobar4" + secret)`.

How arrays are flattened is not specified by the provider. State the rule you chose and why.

## 8. Out of scope for this assignment

The provider also offers renewal (adding a plan to an existing eSIM), top-up packs for day passes and an SMS-push eSIM for US numbers. You do not need them.

"""Exchange boundaries. Transport/SDK exceptions never leave this module verbatim."""
import hashlib
import hmac
import json
import logging
import math
import re
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from decimal import Decimal

from .core import MAX_LEVERAGE_CEILING, Metadata, TradeError, rounded


def truth(value):
    return value is True or value == 'true'


# Binance rejection codes shown to the owner in Chinese, translated from the official USDⓈ-M and
# Portfolio Margin error-code pages (same meanings on both where listed). -4411 (TradFi-Perps
# agreement) is not on those pages; Binance answers "Please sign TradFi-Perps agreement contract",
# and the message match below covers both.
BINANCE_REJECTIONS = {
    -1022: '签名无效', -1111: '价格或数量的小数位超出该合约允许的精度', -1121: '无效的合约代码',
    -1122: '合约状态无效', -2015: 'API Key、IP 或权限不允许此操作', -2019: '保证金不足',
    -2021: '止盈止损触发价会立即触发', -2022: '只减仓订单被拒',
    -2027: '超过当前杠杆下允许的最大仓位', -2028: '保证金余额不足，杠杆低于允许值',
    -4003: '下单数量小于零', -4005: '下单数量超过最大值', -4140: '合约当前状态不允许开仓',
    -4141: '合约已关闭', -4164: '订单名义价值低于交易所最小值（只减仓除外）',
    -4402: '根据当地合规要求，所在地区暂不可使用此功能', -4405: '当前只允许只减仓订单，请稍后再试',
    -4411: '需先在币安 App 签署美股合约（TradFi）协议',
}
AGREEMENT = BINANCE_REJECTIONS[-4411]
SECRETISH = re.compile(r'0x[0-9a-fA-F]{8,}|[A-Za-z0-9+/=_-]{24,}')


def exchange_text(value, limit=120):
    """Exchange-provided reason: printable text only (Chinese kept), long key/signature/address-like
    runs masked, whitespace collapsed, length capped."""
    if not isinstance(value, str):
        return ''
    text = ''.join(c if not unicodedata.category(c).startswith(('C', 'Z')) or c == ' ' else ' ' for c in value)
    text = SECRETISH.sub('***', ' '.join(text.split()))
    return text[:limit].strip()


class ExchangeFailure(TradeError):
    def __init__(self, code=None, msg=None):
        reason = exchange_text(msg)
        lowered = reason.lower()
        if code == -4411 or ('tradfi' in lowered and ('agreement' in lowered or 'sign' in lowered)):
            message = AGREEMENT
        elif code in BINANCE_REJECTIONS:
            message = f'{BINANCE_REJECTIONS[code]}（{code}）'
        elif code is not None:
            message = f'交易所拒单（{code}）' + (f'：{reason}' if reason else '')
        else:
            message = '交易所暂时无法连接或拒绝了请求'
        super().__init__(message, 502)
        self.code = code


def http_json(url, data=None, headers=None, method=None):
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=8) as response:
            return json.load(response)
    except urllib.error.HTTPError as exc:
        code, msg = None, None
        try:
            body = json.loads(exc.read(32768))
            code, msg = body.get('code'), body.get('msg')
        except Exception:
            pass
        raise ExchangeFailure(code, msg) from None
    except Exception:
        raise ExchangeFailure() from None


def normalized_binance(row, algo=False):
    status = row.get('algoStatus') if algo else row.get('status')
    state = {'NEW': 'open', 'PARTIALLY_FILLED': 'partial', 'FILLED': 'filled', 'CANCELED': 'canceled',
             'CANCELLED': 'canceled', 'EXPIRED': 'canceled', 'REJECTED': 'rejected',
             'FINISHED': 'filled', 'TRIGGERED': 'open'}.get(status, 'uncertain')
    qty = float(row.get('executedQty') or row.get('actualQty') or 0)
    price = float(row.get('avgPrice') or row.get('actualPrice') or 0)
    if qty and not price:
        price = float(row.get('cumQuote') or 0) / qty
    return dict(id=('algo:' + str(row['algoId'])) if algo else str(row['orderId']), status=state,
                filled=qty, price=price)


BINANCE_CONTRACT_TYPES = ('PERPETUAL', 'TRADIFI_PERPETUAL')
# Income types that are profit or loss (USDⓈ-M and PM income docs; SPECIAL_FUNDING_FEE is the TradFi
# dividend funding fee, USDⓈ-M change log 2026-09-10). Everything else (TRANSFER, WELCOME_BONUS,
# rebates, kickbacks...) is excluded, so a deposit or bonus can never hide a loss.
PNL_INCOME = frozenset(('REALIZED_PNL', 'COMMISSION', 'FUNDING_FEE', 'SPECIAL_FUNDING_FEE',
                        'INSURANCE_CLEAR', 'DELIVERED_SETTELMENT'))


class Binance:
    def __init__(self, key, secret, testnet=False):
        self.key, self.secret = key, secret
        self.base = 'https://demo-fapi.binance.com' if testnet else 'https://fapi.binance.com'
        self.signed_base = self.base
        self.income_path = '/fapi/v1/income'
        self.offset = 0
        self.synced_at = 0
        self.metadata_at = 0
        self.markets = {}

    def public(self, path, params=None):
        query = urllib.parse.urlencode(params or {}, quote_via=urllib.parse.quote, safe='', encoding='utf-8')
        return http_json(self.base + path + ('?' + query if query else ''))

    def call(self, method, path, params=None):
        if time.monotonic() - self.synced_at > 60:
            start = time.time() * 1000
            remote = self.public('/fapi/v1/time')['serverTime']
            self.offset = remote - (start + time.time() * 1000) / 2
            self.synced_at = time.monotonic()
        params = {**(params or {}), 'timestamp': int(time.time() * 1000 + self.offset), 'recvWindow': 5000}
        return http_json(self.signed_base + path + '?' + self.signed_query(params), headers={'X-MBX-APIKEY': self.key}, method=method)

    def signed_query(self, params):
        # Binance requires non-ASCII symbols (e.g. 龙虾USDT) to be UTF-8 percent-encoded. Encode once and
        # sign exactly the string that is sent, so the signed payload and the request never diverge.
        query = urllib.parse.urlencode(params, quote_via=urllib.parse.quote, safe='', encoding='utf-8')
        if not query.isascii():
            raise TradeError('Cannot encode request')
        return query + '&signature=' + hmac.new(self.secret.encode(), query.encode('ascii'), hashlib.sha256).hexdigest()

    def refresh(self):
        info = self.public('/fapi/v1/exchangeInfo')
        # TRADIFI_PERPETUAL (US equities, gold, oil...) shares the USDⓈ-M order/position API.
        # No session logic: status TRADING is the only gate; closed-market rejections surface as-is.
        self.markets = {row['symbol']: row for row in info['symbols']
                        if row['contractType'] in BINANCE_CONTRACT_TYPES and row['status'] == 'TRADING'
                        and row['quoteAsset'] == 'USDT' and row['marginAsset'] == 'USDT'}
        # Asset class of every listed USDⓈ-M symbol, including ones no longer trading (exposure keys).
        self.classes = {row['symbol']: 'tradfi' if row['contractType'] == 'TRADIFI_PERPETUAL' else 'crypto'
                        for row in info['symbols'] if row['contractType'] in BINANCE_CONTRACT_TYPES}
        self.metadata_at = time.monotonic()

    def asset_class(self, symbol):
        try:
            if time.monotonic() - self.metadata_at > 300 or not getattr(self, 'classes', None):
                self.refresh()
        except Exception:
            return None  # unknown class: the engine counts both crypto and TradFi exposure
        return self.classes.get(symbol.upper() + 'USDT')

    def income(self, since):
        """Today's realized PnL from every income row since `since`.

        incomeType is omitted ("all kinds of flow will be returned"), so no enum value is forced on
        an endpoint that may not accept it. Neither /fapi/v1/income nor /papi/v1/um/income has a
        page parameter: walk startTime (inclusive) and dedupe by (incomeType, tranId), which is
        unique per type. Only PnL types count; transfers, bonuses and rebates never offset a loss.
        """
        seen, total, start = set(), Decimal(0), int(since * 1000)
        for _ in range(100):
            rows = self.call('GET', self.income_path, {'startTime': start, 'limit': 1000})
            for r in rows:
                key = (r.get('incomeType'), str(r['tranId']))
                if key in seen:
                    continue
                seen.add(key)
                if key[0] not in PNL_INCOME:
                    continue
                if r.get('asset', 'USDT') != 'USDT':
                    raise TradeError('Non-USDT fee/PnL history unsupported; disable fee-token discount')
                total += Decimal(r['income'])
            if len(rows) < 1000:
                return total
            last = max(int(r['time']) for r in rows)
            if last <= start:
                break  # more than a full page in one millisecond: cannot prove completeness
            start = last
        raise TradeError('Daily PnL history incomplete')

    def exchange_cid(self, cid):
        return cid  # newClientOrderId / clientAlgoId are sent and reported verbatim

    def metadata(self, symbol):
        if not isinstance(symbol, str):
            raise TradeError('Invalid symbol')
        if time.monotonic() - self.metadata_at > 300 or not self.markets:
            self.refresh()
        pair = symbol.upper()
        if not pair.endswith('USDT'):
            pair += 'USDT'
        if pair not in self.markets:
            raise TradeError('No supported Binance USDT perpetual (crypto or TradFi) for symbol')
        row = self.markets[pair]
        filters = {f['filterType']: f for f in row['filters']}
        lot, tick = filters['LOT_SIZE'], filters['PRICE_FILTER']
        return Metadata(pair[:-4], lot['stepSize'], tick['tickSize'], lot['minQty'],
                        filters['MIN_NOTIONAL']['notional'], MAX_LEVERAGE_CEILING, lot['maxQty'])

    def price(self, symbol):
        return float(self.public('/fapi/v1/premiumIndex', {'symbol': symbol + 'USDT'})['markPrice'])

    def prepare(self, symbol, leverage):
        if truth(self.call('GET', '/fapi/v1/positionSide/dual')['dualSidePosition']):
            raise TradeError('Binance hedge mode is unsupported; configure one-way mode', 409)
        pair = symbol + 'USDT'
        brackets = self.call('GET', '/fapi/v1/leverageBracket', {'symbol': pair})
        if not brackets or leverage > max(int(b['initialLeverage']) for b in brackets[0]['brackets']):
            raise TradeError('Leverage exceeds exchange market maximum', 409)
        risks = self.call('GET', '/fapi/v2/positionRisk', {'symbol': pair})
        if any(float(p['positionAmt']) != 0 and p['marginType'] != 'isolated' for p in risks):
            raise TradeError('Existing cross-margin position; close explicitly before opening', 409)
        try:
            self.call('POST', '/fapi/v1/marginType', {'symbol': pair, 'marginType': 'ISOLATED'})
        except ExchangeFailure as exc:
            if exc.code != -4046:  # Already in requested margin mode.
                raise
        result = self.call('POST', '/fapi/v1/leverage', {'symbol': pair, 'leverage': leverage})
        verify = self.call('GET', '/fapi/v2/positionRisk', {'symbol': pair})
        if int(result['leverage']) != leverage or not verify or any(p['marginType'] != 'isolated' or p['positionSide'] != 'BOTH' or int(p['leverage']) != leverage for p in verify):
            raise TradeError('Cannot confirm isolated one-way leverage', 409)

    def snapshot(self, since, *, include_pnl=True):
        account = self.call('GET', '/fapi/v3/account')
        if truth(self.call('GET', '/fapi/v1/positionSide/dual')['dualSidePosition']):
            raise TradeError('One-way mode required')
        if truth(self.call('GET', '/fapi/v1/multiAssetsMargin')['multiAssetsMargin']):
            raise TradeError('Single-asset USDT margin mode required')
        risks = self.call('GET', '/fapi/v2/positionRisk')
        marks = {r['symbol']: float(r['markPrice']) for r in risks}
        positions = []
        for row in risks:
            qty = float(row['positionAmt'])
            if qty == 0:
                continue
            if row['positionSide'] != 'BOTH' or not row['symbol'].endswith('USDT'):
                raise TradeError('Unsupported account positions; USDT one-way account required')
            positions.append(dict(symbol=row['symbol'][:-4], side='long' if qty > 0 else 'short', size=abs(qty),
                                  notional=abs(qty * float(row['markPrice'])), entryPrice=float(row['entryPrice']),
                                  markPrice=float(row['markPrice']), unrealizedPnl=float(row['unRealizedProfit']),
                                  liquidationPrice=float(row['liquidationPrice']) or None, leverage=int(row['leverage'])))
        orders = self.open_orders(self.call('GET', '/fapi/v1/openOrders'), self.call('GET', '/fapi/v1/openAlgoOrders'), marks)
        realized = self.income(since) if include_pnl else Decimal(0)
        return dict(equity=float(account['totalMarginBalance']), availableBalance=float(account['availableBalance']),
                    positions=positions, orders=orders, realized=float(realized))

    def open_orders(self, regular, algos, marks):
        if isinstance(algos, dict):
            if not isinstance(algos.get('orders'), list):
                raise TradeError('Cannot confirm conditional open orders')
            algos = algos['orders']
        orders = []
        for row, algo in [(r, False) for r in regular] + [(r, True) for r in algos]:
            pair = row['symbol']
            if not pair.endswith('USDT'):
                raise TradeError('Unsupported pending contract')
            orders.append(dict(id=('algo:' + str(row['algoId'])) if algo else str(row['orderId']),
                               symbol=pair[:-4], side=row['side'].lower(), type=row.get('orderType', row.get('type', 'limit')),
                               price=next((float(v) for v in (row.get('price'), row.get('triggerPrice'), row.get('stopPrice')) if v and float(v)), None),
                               size=max(0, float(row.get('quantity') or row.get('origQty') or 0) - float(row.get('executedQty') or 0)),
                               reduceOnly=truth(row.get('reduceOnly')) or truth(row.get('closePosition')),
                               markPrice=marks.get(pair) or self.price(pair[:-4]),
                               clientOrderId=row.get('clientAlgoId') if algo else row.get('clientOrderId'),
                               status='open', createdAt=int(row.get('time') or row.get('createTime') or 0)))
        return orders

    def submit(self, order):
        params = dict(symbol=order['symbol'] + 'USDT', side=order['side'].upper(), quantity=order['qty'], reduceOnly=str(order['reduceOnly']).lower())
        trigger = order.get('trigger')
        if trigger:
            params.update(algoType='CONDITIONAL', type='STOP_MARKET' if trigger == 'sl' else 'TAKE_PROFIT_MARKET',
                          triggerPrice=order['price'], workingType='MARK_PRICE', clientAlgoId=order['cid'])
            path = '/fapi/v1/algoOrder'
        else:
            params.update(type='LIMIT', price=order['price'], timeInForce=order['tif'],
                          newClientOrderId=order['cid'], newOrderRespType='RESULT', positionSide='BOTH')
            path = '/fapi/v1/order'
        try:
            response = self.call('POST', path, params)
        except ExchangeFailure as exc:
            if exc.code is not None and exc.code not in (-1006, -1007):
                return dict(id='', status='rejected', filled=0, price=0, warning=str(exc))
            raise
        if trigger:
            return dict(id='algo:' + str(response['algoId']), status='open', filled=0, price=0)
        return normalized_binance(response)

    def query(self, symbol, cid, trigger=False):
        try:
            if trigger:
                row = self.call('GET', '/fapi/v1/algoOrder', {'clientAlgoId': cid})
                actual = row.get('actualOrderId')
                if actual and str(actual) != '0':
                    executed = self.call('GET', '/fapi/v1/order', {'symbol': symbol + 'USDT', 'orderId': actual})
                    result = normalized_binance(executed)
                    result['id'] = 'algo:' + str(row['algoId'])
                    return result
                result = normalized_binance(row, True)
                # actualQty is requested child size, not proof that the child filled.
                result.update(filled=0, price=0)
                if result['status'] == 'filled':
                    result['status'] = 'uncertain'
                return result
            else:
                row = self.call('GET', '/fapi/v1/order', {'symbol': symbol + 'USDT', 'origClientOrderId': cid})
            return normalized_binance(row, trigger)
        except ExchangeFailure as exc:
            if exc.code in (-2013, -2011):
                return None  # Absence is NOT permission to resubmit.
            raise

    def cancel(self, symbol, order_id):
        if order_id.startswith('algo:'):
            self.call('DELETE', '/fapi/v1/algoOrder', {'algoId': order_id[5:]})
        else:
            self.call('DELETE', '/fapi/v1/order', {'symbol': symbol + 'USDT', 'orderId': order_id})
        return dict(id=order_id, status='cancel_requested')


class BinancePortfolio(Binance):
    """Portfolio Margin (unified) account: signed UM calls on papi; market data stays on fapi.

    Field names follow binance-connector-python's portfolio-margin models. PM UM positions are
    always cross-margined against the unified account, so the isolated-margin step is skipped;
    one-way mode, leverage and every engine risk limit still apply. Equity is the unified
    account equity in USD, so keep only USDT/USDC in this account.
    """

    def __init__(self, key, secret):
        super().__init__(key, secret, False)
        self.signed_base = 'https://papi.binance.com'
        self.income_path = '/papi/v1/um/income'

    def prepare(self, symbol, leverage):
        if truth(self.call('GET', '/papi/v1/um/positionSide/dual')['dualSidePosition']):
            raise TradeError('Binance hedge mode is unsupported; configure one-way mode', 409)
        pair = symbol + 'USDT'
        brackets = self.call('GET', '/papi/v1/um/leverageBracket', {'symbol': pair})
        if not brackets or leverage > max(int(b['initialLeverage']) for b in brackets[0]['brackets']):
            raise TradeError('Leverage exceeds exchange market maximum', 409)
        result = self.call('POST', '/papi/v1/um/leverage', {'symbol': pair, 'leverage': leverage})
        verify = self.call('GET', '/papi/v1/um/positionRisk', {'symbol': pair})
        if int(result['leverage']) != leverage or any(p.get('positionSide', 'BOTH') != 'BOTH' or int(p['leverage']) != leverage for p in verify):
            raise TradeError('Cannot confirm one-way leverage', 409)

    def snapshot(self, since, *, include_pnl=True):
        account = self.call('GET', '/papi/v1/account')
        if truth(self.call('GET', '/papi/v1/um/positionSide/dual')['dualSidePosition']):
            raise TradeError('One-way mode required')
        risks = self.call('GET', '/papi/v1/um/positionRisk')
        marks = {r['symbol']: float(r['markPrice']) for r in risks}
        positions = []
        for row in risks:
            qty = float(row['positionAmt'])
            if qty == 0:
                continue
            if row.get('positionSide', 'BOTH') != 'BOTH' or not row['symbol'].endswith('USDT'):
                raise TradeError('Unsupported account positions; USDT one-way account required')
            positions.append(dict(symbol=row['symbol'][:-4], side='long' if qty > 0 else 'short', size=abs(qty),
                                  notional=abs(qty * float(row['markPrice'])), entryPrice=float(row['entryPrice']),
                                  markPrice=float(row['markPrice']), unrealizedPnl=float(row['unRealizedProfit']),
                                  liquidationPrice=float(row.get('liquidationPrice') or 0) or None, leverage=int(row['leverage'])))
        orders = self.open_orders(self.call('GET', '/papi/v1/um/openOrders'), self.call('GET', '/papi/v1/um/algo/openAlgoOrders'), marks)
        realized = self.income(since) if include_pnl else Decimal(0)
        return dict(equity=float(account['accountEquity']), availableBalance=float(account['totalAvailableBalance']),
                    positions=positions, orders=orders, realized=float(realized))

    def submit(self, order):
        pair = order['symbol'] + 'USDT'
        params = dict(symbol=pair, side=order['side'].upper(), quantity=order['qty'], reduceOnly=str(order['reduceOnly']).lower())
        trigger = order.get('trigger')
        if trigger:
            params.update(algoType='CONDITIONAL', type='STOP_MARKET' if trigger == 'sl' else 'TAKE_PROFIT_MARKET',
                          triggerPrice=order['price'], workingType='MARK_PRICE', clientAlgoId=order['cid'])
            path = '/papi/v1/um/algo/order'
        else:
            params.update(type='LIMIT', price=order['price'], timeInForce=order['tif'],
                          newClientOrderId=order['cid'], newOrderRespType='RESULT', positionSide='BOTH')
            path = '/papi/v1/um/order'
        try:
            response = self.call('POST', path, params)
        except ExchangeFailure as exc:
            if exc.code is not None and exc.code not in (-1006, -1007):
                return dict(id='', status='rejected', filled=0, price=0, warning=str(exc))
            raise
        if trigger:
            return dict(id='algo:' + str(response['algoId']), status='open', filled=0, price=0)
        result = normalized_binance(response)
        if result['filled'] and not result['price']:
            # The PM new-order response carries no avgPrice; read it back. If that read fails the
            # engine sees filled>0 with price 0, keeps the intent uncertain and reconciles by query.
            try:
                result = normalized_binance(self.call('GET', '/papi/v1/um/order', {'symbol': pair, 'orderId': response['orderId']}))
            except ExchangeFailure:
                pass
        return result

    def query(self, symbol, cid, trigger=False):
        pair = symbol + 'USDT'
        try:
            if trigger:
                row = self.call('GET', '/papi/v1/um/algo/algoOrder', {'clientAlgoId': cid})
                actual = row.get('actualOrderId')
                if actual and str(actual) != '0':
                    result = normalized_binance(self.call('GET', '/papi/v1/um/order', {'symbol': pair, 'orderId': actual}))
                    result['id'] = 'algo:' + str(row['algoId'])
                    return result
                result = normalized_binance(row, True)
                result.update(filled=0, price=0)
                if result['status'] == 'filled':
                    result['status'] = 'uncertain'
                return result
            return normalized_binance(self.call('GET', '/papi/v1/um/order', {'symbol': pair, 'origClientOrderId': cid}))
        except ExchangeFailure as exc:
            if exc.code in (-2013, -2011):
                return None  # Absence is NOT permission to resubmit.
            raise

    def cancel(self, symbol, order_id):
        if order_id.startswith('algo:'):
            self.call('DELETE', '/papi/v1/um/algo/order', {'algoId': order_id[5:]})
        else:
            self.call('DELETE', '/papi/v1/um/order', {'symbol': symbol + 'USDT', 'orderId': order_id})
        return dict(id=order_id, status='cancel_requested')


def hl_tick(price, sz_decimals):
    # Perps: <= 5 significant figures OR integer, and <= 6-szDecimals fractional digits.
    digits = max(0, min(6 - sz_decimals, 5 - (Decimal(str(price)).adjusted() + 1)))
    return str(Decimal(1).scaleb(-digits))


# '' is the native perp dex; 'xyz' is the HIP-3 dex with US equities and commodities (xyz:NVDA, xyz:GOLD).
# Each dex is its own clearinghouse: positions, orders, mids and margin are read per dex.
HL_DEXES = ('', 'xyz')
# Account abstraction (Hyperliquid "account abstraction modes"): only Standard keeps separate
# per-dex perp balances, which is what positions, margin and equity are read from here. In
# Unified / Portfolio Margin balances live in the spot clearinghouse and per-dex states are not
# meaningful, so openings are refused there. userAbstraction returns "unifiedAccount" |
# "portfolioMargin" | "disabled" | "default" | "dexAbstraction"; "disabled" is the value
# userSetAbstraction uses for Standard. "default" (never chosen) and the discontinued
# dexAbstraction are not confirmed to be Standard, so they are refused too.
HL_STANDARD_MODES = ('disabled',)
HL_MODE_NAMES = {'unifiedAccount': '统一账户（Unified）', 'portfolioMargin': '组合保证金（Portfolio Margin）',
                 'default': '未明确设置', 'dexAbstraction': 'DEX abstraction（已停用）'}


def hl_dex(symbol):
    return symbol.split(':', 1)[0] if ':' in symbol else ''


class Hyperliquid:
    def __init__(self, account, private_key, testnet=False):
        # Optional SDK import is deliberately behind complete account configuration.
        logging.getLogger().setLevel(logging.WARNING)
        from eth_account import Account
        from hyperliquid.api import API
        from hyperliquid.exchange import Exchange
        from hyperliquid.info import Info
        from hyperliquid.utils.types import Cloid
        self.Cloid = Cloid
        self.account = account
        base = 'https://api.hyperliquid-testnet.xyz' if testnet else 'https://api.hyperliquid.xyz'
        # Testnet may not run an xyz dex: use only the supported dexes the venue actually lists.
        listed = {d['name'] for d in API(base, 8).post('/info', {'type': 'perpDexs'})[1:] if d}
        self.dex_list = [d for d in HL_DEXES if d == '' or d in listed]
        # perp_dexs makes the SDK map xyz names to HIP-3 asset ids (100000 + dex_index * 10000 + index).
        self.info = Info(base, skip_ws=True, perp_dexs=self.dex_list, timeout=8)
        self.exchange = Exchange(Account.from_key(private_key), base, account_address=account,
                                 perp_dexs=self.dex_list, timeout=8)
        self.universe = {}
        self.meta_at = 0

    def dexes(self):
        return getattr(self, 'dex_list', HL_DEXES)

    @staticmethod
    def asset_class(symbol):
        return 'tradfi' if hl_dex(symbol) else 'crypto'

    @staticmethod
    def exchange_cid(cid):
        return '0x' + hashlib.sha256(cid.encode()).hexdigest()[:32]

    def metadata(self, symbol):
        if not self.universe or time.monotonic() - self.meta_at > 300:
            self.universe = {r['name']: r for dex in self.dexes() for r in self.info.meta(dex=dex)['universe'] if not r.get('isDelisted')}
            self.meta_at = time.monotonic()
        matches = [s for s in self.universe if s.upper() == symbol.upper()]
        if len(matches) != 1:
            raise TradeError('No unambiguous Hyperliquid perpetual (native or xyz) for symbol')
        symbol = matches[0]
        if hasattr(self, 'exchange') and symbol not in self.exchange.info.name_to_coin:
            # A market listed after startup has no SDK asset id yet; never let order signing fail mid-intent.
            raise TradeError('Hyperliquid 新上架合约：重启交易服务后再下单', 409)
        row = self.universe[symbol]
        step = str(Decimal(1).scaleb(-row['szDecimals']))
        return Metadata(symbol, step, hl_tick(self.price(symbol), row['szDecimals']), step, '10', min(MAX_LEVERAGE_CEILING, row['maxLeverage']))

    def price(self, symbol):
        return float(self.info.all_mids(dex=hl_dex(symbol))[symbol])

    def prepare(self, symbol, leverage):
        blocked = self.mode_block()
        if blocked:
            raise TradeError(blocked, 409)
        dex = hl_dex(symbol)
        positions = self.info.user_state(self.account, dex=dex)['assetPositions']
        if any(p['position']['coin'] == symbol and float(p['position']['szi']) != 0 and p['position']['leverage']['type'] != 'isolated' for p in positions):
            raise TradeError('Existing Hyperliquid cross position; close explicitly first', 409)
        result = self.exchange.update_leverage(leverage, symbol, is_cross=False)
        if result.get('status') != 'ok':
            raise TradeError('Isolated leverage update rejected', 409)
        verify = self.info.user_state(self.account, dex=dex)['assetPositions']
        for item in verify:
            p = item['position']
            if p['coin'] == symbol and float(p['szi']) != 0 and (p['leverage']['type'] != 'isolated' or int(p['leverage']['value']) != leverage):
                raise TradeError('Cannot confirm isolated leverage', 409)

    def snapshot(self, since, *, include_pnl=True):
        # Read the mode first and again at the end: equity below is only meaningful in Standard mode.
        blocked = self.mode_block()
        positions, orders, equity, by_dex = [], [], 0.0, {}
        for dex in self.dexes():
            state = self.info.user_state(self.account, dex=dex)
            # Standard mode: separate clearinghouses hold separate collateral, so account values add up.
            # Unified / Portfolio Margin keep balances in spot; this sum is then not the account's equity.
            equity += float(state['marginSummary']['accountValue'])
            by_dex[dex] = float(state['withdrawable'])
            for item in state['assetPositions']:
                p = item['position']
                qty = float(p['szi'])
                if qty == 0:
                    continue
                positions.append(dict(symbol=p['coin'], side='long' if qty > 0 else 'short', size=abs(qty),
                                      notional=abs(float(p['positionValue'])), entryPrice=float(p['entryPx']),
                                      markPrice=abs(float(p['positionValue']) / qty), unrealizedPnl=float(p['unrealizedPnl']),
                                      liquidationPrice=float(p['liquidationPx']) if p.get('liquidationPx') else None,
                                      leverage=int(p['leverage']['value'])))
            mids = self.info.all_mids(dex=dex)
            orders += [dict(id=str(o['oid']), symbol=o['coin'], side='buy' if o['side'] == 'B' else 'sell',
                            type=o.get('orderType', 'limit'), price=float(o['limitPx']) or None, size=float(o['sz']),
                            reduceOnly=bool(o.get('reduceOnly', False)), clientOrderId=o.get('cloid'), status='open',
                            markPrice=float(mids[o['coin']]),
                            createdAt=int(o['timestamp'])) for o in self.info.frontend_open_orders(self.account, dex=dex)]
        # Fills and funding are per user and include HIP-3 coins (prefixed xyz:).
        fills = self.fills_since(int(since * 1000)) if include_pnl else []
        realized = sum(float(f['closedPnl']) - float(f['fee']) for f in fills)
        funding = self.info.user_funding_history(self.account, int(since * 1000)) if include_pnl else []
        if len(funding) >= 500:
            raise TradeError('Daily funding history incomplete')
        realized += sum(float(f['delta']['usdc']) for f in funding)
        # Confirm the mode again after every balance read: a switch to Unified mid-snapshot would
        # otherwise pass perp-dex balances off as Standard equity. Only Standard at both ends counts;
        # a failed read or a change returns the refusal reason (openings blocked, nothing written).
        blocked = blocked or self.mode_block()
        return dict(equity=equity, availableBalance=sum(by_dex.values()), availableByDex=by_dex,
                    openBlocked=blocked, equityComparable=blocked is None,
                    positions=positions, orders=orders, realized=realized)

    def fills_since(self, start):
        collected = {}
        while True:
            rows = self.info.user_fills_by_time(self.account, start, aggregate_by_time=False)
            for row in rows:
                collected[(row['tid'], row['oid'])] = row
            if len(rows) < 2000:
                return list(collected.values())
            last = max(int(r['time']) for r in rows)
            if last <= start:
                raise TradeError('Fill history truncated; opening blocked')
            start = last  # inclusive; dedup by tid, never skip fills at the boundary

    def cloid(self, cid):
        return self.Cloid.from_str(self.exchange_cid(cid))

    def mode_block(self):
        """None when openings are allowed; otherwise the Chinese reason. Never changes the mode."""
        try:
            mode = self.info.query_user_abstraction_state(self.account)
        except Exception:
            return 'Hyperliquid 账户模式暂时无法确认，暂停开仓；撤单和平仓不受影响'
        if mode in HL_STANDARD_MODES:
            return None
        name = HL_MODE_NAMES.get(mode, '未知' if not isinstance(mode, str) else exchange_text(mode, 40) or '未知')
        return (f'Hyperliquid 账户模式为{name}，交易服务只支持标准（Standard）模式开仓：请在 Hyperliquid 把账户切换为'
                '标准模式后再开仓；撤单和平仓不受影响')

    def rejection(self, symbol, reason):
        reason = exchange_text(reason)
        message = 'Hyperliquid 拒单' + (f'：{reason}' if reason else '')
        dex = hl_dex(symbol)
        if dex and 'margin' in reason.lower():
            try:
                available = float(self.info.user_state(self.account, dex=dex)['withdrawable'])
                where = f'当前 {dex} 可用 {available:.2f} USDC'
            except Exception:
                where = f'{dex} 可用额暂时读不到'
            message += (f'。{dex}（美股/商品）保证金与原生永续分开，{where}：请先在 Hyperliquid 把 USDC 划转到 {dex} 再下单')
        return message

    def submit(self, order):
        meta = self.metadata(order['symbol'])
        tick = hl_tick(order['price'], self.universe[meta.symbol]['szDecimals'])
        price = rounded(order['price'], tick, up=order['side'] == 'sell')
        kind = ({'trigger': {'triggerPx': float(price), 'isMarket': True, 'tpsl': order['trigger']}}
                if order.get('trigger') else {'limit': {'tif': 'Ioc' if order['tif'] == 'IOC' else 'Gtc'}})
        response = self.exchange.order(meta.symbol, order['side'] == 'buy', float(order['qty']), float(price), kind,
                                       reduce_only=order['reduceOnly'], cloid=self.cloid(order['cid']))
        if response.get('status') != 'ok':
            return dict(id='', status='rejected', filled=0, price=0, warning=self.rejection(meta.symbol, response.get('response')))
        status = response['response']['data']['statuses'][0]
        if 'error' in status:
            return dict(id='', status='rejected', filled=0, price=0, warning=self.rejection(meta.symbol, status['error']))
        if 'filled' in status:
            fill = status['filled']
            return dict(id=str(fill['oid']), status='filled', filled=float(fill['totalSz']), price=float(fill['avgPx']))
        if 'resting' in status:
            return dict(id=str(status['resting']['oid']), status='open', filled=0, price=0)
        return dict(id='', status='uncertain', filled=0, price=0, warning='Execution uncertain; query same client ID')

    def query(self, symbol, cid, trigger=False):
        response = self.info.query_order_by_cloid(self.account, self.cloid(cid))
        if response.get('status') == 'unknownOid':
            return None
        detail = response['order']
        row = detail['order']
        oid = row['oid']
        # Status order sizes are remaining sizes, never use origSz as a confirmed fill.
        fills = [f for f in self.fills_since(max(0, int(row['timestamp']) - 1000)) if f['oid'] == oid]
        qty = float(sum((Decimal(f['sz']) for f in fills), Decimal(0)))
        price = sum(float(f['sz']) * float(f['px']) for f in fills) / qty if qty else 0
        status = detail['status']
        mapped = ('filled' if status == 'filled' else 'open' if status in ('open', 'triggered') else
                  'rejected' if 'reject' in status.lower() else 'canceled' if 'cancel' in status.lower() else 'uncertain')
        if mapped == 'filled' and not qty:
            # An order can become filled before the fills endpoint includes its trades.
            # A terminal journal state would otherwise stop reconciliation and skip SL/TP.
            return dict(id=str(oid), status='uncertain', filled=0, price=0,
                        warning='Filled order trades not visible yet; reconciling before protection')
        return dict(id=str(oid), status='partial' if mapped == 'open' and qty else mapped, filled=qty, price=price,
                    fee=sum(float(f['fee']) for f in fills))

    def cancel(self, symbol, order_id):
        response = self.exchange.cancel(symbol, int(order_id))
        if response.get('status') != 'ok' or response['response']['data']['statuses'][0] != 'success':
            raise TradeError('Hyperliquid cancellation not confirmed', 502)
        return dict(id=order_id, status='cancel_requested')


def configured_adapters(env):
    adapters = {}
    if env.get('BINANCE_TRADE_API_KEY') and env.get('BINANCE_TRADE_API_SECRET') and env.get('BINANCE_TRADE_ACCOUNT', 'standard') == 'portfolio':
        if env.get('BINANCE_TRADE_TESTNET', 'true').lower() == 'true':
            raise TradeError('Binance portfolio margin has no testnet; set BINANCE_TRADE_TESTNET=false')
        adapters['binance'] = BinancePortfolio(env['BINANCE_TRADE_API_KEY'], env['BINANCE_TRADE_API_SECRET'])
    elif env.get('BINANCE_TRADE_API_KEY') and env.get('BINANCE_TRADE_API_SECRET'):
        adapters['binance'] = Binance(env['BINANCE_TRADE_API_KEY'], env['BINANCE_TRADE_API_SECRET'], env.get('BINANCE_TRADE_TESTNET', 'true').lower() == 'true')
    if env.get('HL_ACCOUNT_ADDRESS') and env.get('HL_AGENT_PRIVATE_KEY'):
        adapters['hyperliquid'] = Hyperliquid(env['HL_ACCOUNT_ADDRESS'], env['HL_AGENT_PRIVATE_KEY'], env.get('HL_TRADE_TESTNET', 'true').lower() == 'true')
    return adapters

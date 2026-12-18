import time
import unittest
from unittest.mock import patch

from trader.adapters import Binance, BinancePortfolio, Hyperliquid, ExchangeFailure, hl_tick, configured_adapters, http_json
from trader.core import TradeError


class AdapterTests(unittest.TestCase):
    def test_sdk_is_optional_without_configuration(self):
        self.assertEqual(configured_adapters({}), {})

    def test_binance_ioc_and_conditional_api(self):
        adapter = Binance('fake-key', 'fake-secret', True)
        calls = []
        def call(method, path, params):
            calls.append((method, path, params))
            return dict(algoId=12) if 'algoOrder' in path else dict(orderId=1, status='EXPIRED', executedQty='0.4', avgPrice='100')
        adapter.call = call
        plan = dict(cid='sh123', symbol='BTC', side='buy', qty='1', price='101', reduceOnly=False, tif='IOC')
        self.assertEqual(adapter.submit(plan)['filled'], .4)
        self.assertEqual(calls[0][2]['type'], 'LIMIT')
        self.assertEqual(calls[0][2]['timeInForce'], 'IOC')
        plan.update(trigger='sl', reduceOnly=True)
        self.assertEqual(adapter.submit(plan)['id'], 'algo:12')
        self.assertEqual(calls[1][1], '/fapi/v1/algoOrder')
        self.assertEqual(calls[1][2]['reduceOnly'], 'true')
        adapter.cancel('BTC', 'algo:12')
        self.assertEqual(calls[2][1], '/fapi/v1/algoOrder')

    def test_binance_precision_metadata_and_hedge_rejection(self):
        a = Binance('fake', 'fake')
        a.public = lambda _: dict(symbols=[dict(symbol='1000PEPEUSDT', contractType='PERPETUAL', status='TRADING',
            quoteAsset='USDT', marginAsset='USDT', filters=[dict(filterType='LOT_SIZE', stepSize='1', minQty='1', maxQty='999999'),
            dict(filterType='PRICE_FILTER', tickSize='.000001'), dict(filterType='MIN_NOTIONAL', notional='5')])])
        self.assertEqual(a.metadata('1000PEPE').symbol, '1000PEPE')
        with self.assertRaises(TradeError):
            a.metadata('PEPE')  # never silently multiply a requested asset
        a.call = lambda *args: {'dualSidePosition': True}
        with self.assertRaises(TradeError):
            a.prepare('1000PEPE', 3)

    def test_binance_error_mapping_is_chinese_and_sanitized(self):
        self.assertNotIn('secret', str(ExchangeFailure(-2015)))
        # Official meanings (USDⓈ-M / PM error-code pages), code kept for tracing.
        for code, text in ((-2019, '保证金不足'), (-2027, '超过当前杠杆下允许的最大仓位'), (-2028, '保证金余额不足，杠杆低于允许值'),
                           (-4141, '合约已关闭'), (-4003, '下单数量小于零'), (-4140, '合约当前状态不允许开仓'), (-4405, '当前只允许只减仓订单')):
            self.assertTrue(str(ExchangeFailure(code, 'x')).startswith(text), code)
            self.assertIn(f'（{code}）', str(ExchangeFailure(code)))
        self.assertNotIn('下架', str(ExchangeFailure(-4141)))
        self.assertEqual(str(ExchangeFailure()), '交易所暂时无法连接或拒绝了请求')
        # Unknown codes keep the code and the exchange's own reason, Chinese included.
        self.assertEqual(str(ExchangeFailure(-4999, '合约暂时停牌')), '交易所拒单（-4999）：合约暂时停牌')
        self.assertEqual(str(ExchangeFailure(-4999, 'Market is\n\x00closed\u200b.')), '交易所拒单（-4999）：Market is closed .')
        leaked = str(ExchangeFailure(-4999, 'bad signature=' + 'a' * 64 + ' key vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A wallet 0x' + 'b' * 40))
        self.assertNotIn('a' * 24, leaked)
        self.assertNotIn('vmPUZE6mv9SD5VNHk4HlWFsO', leaked)
        self.assertNotIn('b' * 12, leaked)
        self.assertLessEqual(len(str(ExchangeFailure(-4999, 'x ' * 500))), 140)
        a = Binance('fake', 'fake')
        a.call = lambda *args: (_ for _ in ()).throw(ExchangeFailure(-1007))
        with self.assertRaises(ExchangeFailure):
            a.submit(dict(symbol='BTC', side='buy', qty='1', price='100', reduceOnly=False, tif='IOC', cid='sh1'))

    def test_tradfi_agreement_rejection_is_explained_never_signed(self):
        hint = '需先在币安 App 签署美股合约（TradFi）协议'
        self.assertEqual(str(ExchangeFailure(-4411)), hint)
        self.assertEqual(str(ExchangeFailure(-9000, 'Please sign TradFi-Perps agreement contract')), hint)
        for adapter in (Binance('fake', 'fake'), BinancePortfolio('fake', 'fake')):
            calls = []
            def call(method, path, params=None):
                calls.append(path)
                raise ExchangeFailure(-4411, 'Please sign TradFi-Perps agreement contract')
            adapter.call = call
            result = adapter.submit(dict(symbol='NVDA', side='buy', qty='1', price='100', reduceOnly=False, tif='IOC', cid='sh1'))
            self.assertEqual((result['status'], result['warning']), ('rejected', hint))
            self.assertFalse(any('stock/contract' in p for p in calls), 'the agreement is never signed for the owner')
        with patch('trader.adapters.urllib.request.OpenerDirector.open') as opened:
            import io, urllib.error
            opened.side_effect = urllib.error.HTTPError('u', 400, 'bad', {}, io.BytesIO(b'{"code":-4411,"msg":"Please sign TradFi-Perps agreement contract"}'))
            with self.assertRaises(ExchangeFailure) as caught:
                http_json('https://fapi.binance.com/fapi/v1/leverage')
            self.assertEqual(str(caught.exception), hint)

    def test_binance_tradfi_contracts_trade_like_perpetuals(self):
        filters = [dict(filterType='LOT_SIZE', stepSize='.001', minQty='.001', maxQty='1000'),
                   dict(filterType='PRICE_FILTER', tickSize='.01'), dict(filterType='MIN_NOTIONAL', notional='5')]
        row = lambda symbol, kind, status='TRADING', quote='USDT': dict(symbol=symbol + quote, contractType=kind, status=status,
            quoteAsset=quote, marginAsset=quote, filters=filters)
        info = dict(symbols=[row('BTC', 'PERPETUAL'), row('NVDA', 'TRADIFI_PERPETUAL'), row('XAU', 'TRADIFI_PERPETUAL'),
                             row('CL', 'TRADIFI_PERPETUAL'), row('ANTHROPIC', 'TRADIFI_PERPETUAL', 'SETTLING'),
                             row('XAG', 'TRADIFI_PERPETUAL', quote='USDC'), row('BTC', 'CURRENT_QUARTER', quote='USDT_251226')])
        for adapter in (Binance('fake', 'fake'), BinancePortfolio('fake', 'fake')):
            adapter.public = lambda *_: info
            for symbol in ('NVDA', 'XAU', 'CL', 'nvda'):
                meta = adapter.metadata(symbol)
                self.assertEqual((meta.symbol, meta.step, meta.tick, meta.max_leverage), (symbol.upper(), '.001', '.01', 10))
            for symbol in ('ANTHROPIC', 'XAG'):  # not TRADING / not USDT-margined
                with self.assertRaises(TradeError):
                    adapter.metadata(symbol)
        # Every USDⓈ-M write path is symbol-agnostic: TradFi pairs reach the same endpoints.
        for adapter, prefix in ((Binance('fake', 'fake'), '/fapi/v1/'), (BinancePortfolio('fake', 'fake'), '/papi/v1/um/')):
            calls = []
            def call(method, path, params=None):
                calls.append((method, path, params))
                return dict(algoId=3) if 'algo' in path else dict(orderId=4, status='NEW', executedQty='0')
            adapter.call = call
            adapter.submit(dict(cid='sh1', symbol='XAU', side='sell', qty='.01', price='4000', reduceOnly=False, tif='GTC'))
            adapter.submit(dict(cid='sh2', symbol='XAU', side='buy', qty='.01', price='4100', reduceOnly=True, tif='GTC', trigger='sl'))
            adapter.cancel('XAU', '4')
            self.assertTrue(all(c[1].startswith(prefix) for c in calls))
            self.assertEqual([c[2]['symbol'] for c in calls[:3:2]], ['XAUUSDT', 'XAUUSDT'])
            self.assertEqual(calls[1][2]['symbol'], 'XAUUSDT')

    def test_asset_class_and_reported_client_ids(self):
        a = Binance('fake', 'fake')
        a.public = lambda *_: dict(symbols=[
            dict(symbol='STXUSDT', contractType='PERPETUAL', status='TRADING', quoteAsset='USDT', marginAsset='USDT', filters=[]),
            dict(symbol='NVDAUSDT', contractType='TRADIFI_PERPETUAL', status='TRADING', quoteAsset='USDT', marginAsset='USDT', filters=[]),
            dict(symbol='ANTHROPICUSDT', contractType='TRADIFI_PERPETUAL', status='SETTLING', quoteAsset='USDT', marginAsset='USDT', filters=[])])
        self.assertEqual([a.asset_class(s) for s in ('STX', 'NVDA', 'ANTHROPIC', 'GONE')], ['crypto', 'tradfi', 'tradfi', None])
        self.assertEqual(a.exchange_cid('sh1'), 'sh1')
        broken = Binance('fake', 'fake')
        broken.public = lambda *_: (_ for _ in ()).throw(ExchangeFailure())
        self.assertIsNone(broken.asset_class('NVDA'), 'unknown class when metadata is unavailable')
        self.assertEqual((Hyperliquid.asset_class('xyz:STX'), Hyperliquid.asset_class('STX')), ('tradfi', 'crypto'))
        self.assertRegex(Hyperliquid.exchange_cid('sh1'), r'^0x[0-9a-f]{32}$')

    def test_binance_snapshot_counts_tradfi_dividend_funding(self):
        a = Binance('fake', 'fake')
        kinds = []
        def call(method, path, params=None):
            if path.endswith('/account'):
                return dict(totalMarginBalance='1000', availableBalance='900')
            if path.endswith('/dual'):
                return dict(dualSidePosition=False)
            if path.endswith('/multiAssetsMargin'):
                return dict(multiAssetsMargin=False)
            if path.endswith('/positionRisk'):
                return [dict(symbol='NVDAUSDT', positionAmt='2', markPrice='150', entryPrice='140', unRealizedProfit='20',
                             liquidationPrice='70', leverage='3', positionSide='BOTH')]
            if path.endswith('/income'):
                kinds.append(params)
                return [dict(incomeType='SPECIAL_FUNDING_FEE', tranId=1, income='-1.5', asset='USDT', time=2),
                        dict(incomeType='TRANSFER', tranId=1, income='500', asset='USDT', time=2)]
            return []
        a.call = call
        s = a.snapshot(1)
        self.assertEqual(kinds, [{'startTime': 1000, 'limit': 1000}], 'all income types, no page/enum parameters')
        self.assertEqual((s['realized'], s['positions'][0]['symbol'], s['positions'][0]['notional']), (-1.5, 'NVDA', 300))

    def test_binance_signs_exactly_the_percent_encoded_han_symbol_it_sends(self):
        import hashlib, hmac, urllib.parse
        for adapter, host in ((Binance('fake-key', 'fake-secret'), 'https://fapi.binance.com/'), (BinancePortfolio('fake-key', 'fake-secret'), 'https://papi.binance.com/')):
            adapter.synced_at = time.monotonic()
            sent = []
            with patch('trader.adapters.http_json', side_effect=lambda url, **kw: sent.append((url, kw)) or {'orderId': 1, 'status': 'NEW'}):
                adapter.submit(dict(cid='sh1', symbol='龙虾', side='buy', qty='10', price='0.5', reduceOnly=False, tif='GTC'))
            url, kw = sent[0]
            self.assertTrue(url.startswith(host) and url.isascii())
            query = url.split('?', 1)[1]
            payload, signature = query.rsplit('&signature=', 1)
            self.assertIn('symbol=%E9%BE%99%E8%99%BEUSDT&', payload)
            self.assertEqual(signature, hmac.new(b'fake-secret', payload.encode(), hashlib.sha256).hexdigest())
            self.assertEqual(urllib.parse.parse_qs(payload)['symbol'], ['龙虾USDT'])
            self.assertEqual((kw['method'], kw['headers']), ('POST', {'X-MBX-APIKEY': 'fake-key'}))
        # Pinned vector: same key, payload and signature a Binance client computes from the encoded string.
        a = Binance('k', 'secret')
        self.assertEqual(a.signed_query({'symbol': '龙虾USDT', 'timestamp': 1}),
                         'symbol=%E9%BE%99%E8%99%BEUSDT&timestamp=1&signature='
                         + hmac.new(b'secret', b'symbol=%E9%BE%99%E8%99%BEUSDT&timestamp=1', hashlib.sha256).hexdigest())
        self.assertEqual(a.signed_query({'symbol': 'BTCUSDT', 'quantity': '0.5', 'newClientOrderId': 'sh_a-1'}).split('&signature=')[0],
                         'symbol=BTCUSDT&quantity=0.5&newClientOrderId=sh_a-1', 'ASCII requests are unchanged')

    def test_binance_han_metadata_and_public_price(self):
        a = Binance('fake', 'fake')
        urls = []
        with patch('trader.adapters.http_json', side_effect=lambda url, **kw: urls.append(url) or (
                dict(symbols=[dict(symbol='龙虾USDT', contractType='PERPETUAL', status='TRADING', quoteAsset='USDT', marginAsset='USDT',
                                   filters=[dict(filterType='LOT_SIZE', stepSize='1', minQty='1', maxQty='1000000'),
                                            dict(filterType='PRICE_FILTER', tickSize='.0001'), dict(filterType='MIN_NOTIONAL', notional='5')])])
                if 'exchangeInfo' in url else dict(markPrice='0.25'))):
            self.assertEqual(a.metadata('龙虾').symbol, '龙虾')
            self.assertEqual(a.price('龙虾'), .25)
        self.assertTrue(urls[1].endswith('/fapi/v1/premiumIndex?symbol=%E9%BE%99%E8%99%BEUSDT'))

    def test_hl_funding_uses_pinned_official_sdk_method(self):
        class Info:
            def user_state(self, account, dex=''):
                return dict(assetPositions=[], marginSummary={'accountValue': '1000'}, withdrawable='999')
            def frontend_open_orders(self, account, dex=''):
                return []
            def all_mids(self, dex=''):
                return {}
            def user_fills_by_time(self, *args, **kw):
                return [dict(tid=1, oid=2, closedPnl='-5', fee='1')]
            def user_funding_history(self, *args):
                return [{'delta': {'usdc': '-2'}}]
        a = Hyperliquid.__new__(Hyperliquid)
        a.account, a.info, a.dex_list = 'fake', Info(), ['']
        self.assertEqual(a.snapshot(1)['realized'], -8)

    def hl_with_xyz(self):
        position = lambda coin, szi, value, upnl: dict(position=dict(coin=coin, szi=szi, positionValue=value, entryPx='1', unrealizedPnl=upnl,
                                                                     liquidationPx=None, leverage=dict(type='isolated', value=3)))
        test = self
        class Info:
            calls = []
            def meta(self, dex=''):
                return dict(universe=[dict(name='BTC', szDecimals=3, maxLeverage=40)] if dex == '' else
                            [dict(name='xyz:NVDA', szDecimals=3, maxLeverage=20), dict(name='xyz:GOLD', szDecimals=4, maxLeverage=25),
                             dict(name='xyz:CORN', szDecimals=2, maxLeverage=20, isDelisted=True)])
            def all_mids(self, dex=''):
                test.assertIn(dex, ('', 'xyz'))
                return {'BTC': '100000'} if dex == '' else {'xyz:NVDA': '180.5', 'xyz:GOLD': '4300'}
            def user_state(self, account, dex=''):
                self.calls.append(('user_state', dex))
                if dex == '':
                    return dict(assetPositions=[position('BTC', '0.01', '1000', '5')], marginSummary={'accountValue': '1000'}, withdrawable='800')
                return dict(assetPositions=[position('xyz:NVDA', '-2', '361', '-4')], marginSummary={'accountValue': '200'}, withdrawable='50')
            def frontend_open_orders(self, account, dex=''):
                return [] if dex == '' else [dict(oid=7, coin='xyz:GOLD', side='B', limitPx='4200', sz='0.1', reduceOnly=False, timestamp=1)]
            def user_fills_by_time(self, *args, **kw):
                return [dict(tid=1, oid=2, closedPnl='-3', fee='1', coin='xyz:NVDA')]
            def user_funding_history(self, *args):
                return [{'delta': {'coin': 'xyz:NVDA', 'usdc': '-1'}}]
            mode = 'disabled'
            def query_user_abstraction_state(self, account):
                if isinstance(self.mode, Exception):
                    raise self.mode
                return self.mode
        class Exchange:
            sent = []
            info = type('SdkInfo', (), dict(name_to_coin={'BTC': 'BTC', 'xyz:NVDA': 'xyz:NVDA', 'xyz:GOLD': 'xyz:GOLD'}))()
            def update_leverage(self, leverage, name, is_cross=True):
                self.sent.append(('leverage', name, leverage, is_cross))
                return dict(status='ok')
            def order(self, name, is_buy, sz, px, kind, reduce_only=False, cloid=None):
                self.sent.append(('order', name, is_buy, sz, px, kind, reduce_only))
                return self.reply
            def cancel(self, name, oid):
                self.sent.append(('cancel', name, oid))
                return dict(status='ok', response=dict(data=dict(statuses=['success'])))
        a = Hyperliquid.__new__(Hyperliquid)
        a.account, a.info, a.exchange, a.dex_list, a.universe, a.meta_at = 'fake', Info(), Exchange(), ['', 'xyz'], {}, 0
        a.cloid = lambda cid: cid
        return a

    def test_hl_xyz_metadata_routing_and_snapshot(self):
        a = self.hl_with_xyz()
        meta = a.metadata('XYZ:nvda')
        self.assertEqual((meta.symbol, meta.step, meta.max_leverage), ('xyz:NVDA', '0.001', 10))
        self.assertEqual(a.metadata('xyz:GOLD').max_leverage, 10)
        for symbol in ('NVDA', 'GOLD', 'xyz:CORN', 'flx:NVDA'):  # never routed implicitly; delisted/other dexes refused
            with self.subTest(symbol=symbol), self.assertRaises(TradeError):
                a.metadata(symbol)
        self.assertEqual(a.price('xyz:NVDA'), 180.5)
        s = a.snapshot(1)
        self.assertEqual((s['equity'], s['availableBalance'], s['realized']), (1200, 850, -5))
        self.assertEqual(sorted(p['symbol'] for p in s['positions']), ['BTC', 'xyz:NVDA'])
        self.assertEqual((s['orders'][0]['symbol'], s['orders'][0]['markPrice']), ('xyz:GOLD', 4300))
        a.prepare('xyz:NVDA', 3)
        self.assertEqual(a.exchange.sent[-1], ('leverage', 'xyz:NVDA', 3, False))
        with self.assertRaises(TradeError):
            a.prepare('xyz:NVDA', 5)  # the exchange did not confirm the isolated leverage
        self.assertEqual(a.info.calls[-2:], [('user_state', 'xyz'), ('user_state', 'xyz')])
        a.cancel('xyz:GOLD', '7')
        self.assertEqual(a.exchange.sent[-1], ('cancel', 'xyz:GOLD', 7))

    def test_hl_xyz_orders_and_margin_hint(self):
        a = self.hl_with_xyz()
        a.exchange.reply = dict(status='ok', response=dict(data=dict(statuses=[dict(resting=dict(oid=9))])))
        r = a.submit(dict(cid='c1', symbol='xyz:NVDA', side='buy', qty='1', price='181.234', reduceOnly=False, tif='GTC'))
        self.assertEqual((r['status'], a.exchange.sent[-1][1], a.exchange.sent[-1][4]), ('open', 'xyz:NVDA', 181.23))
        a.submit(dict(cid='c2', symbol='xyz:NVDA', side='sell', qty='1', price='170', reduceOnly=True, tif='GTC', trigger='sl'))
        self.assertEqual((a.exchange.sent[-1][5]['trigger']['tpsl'], a.exchange.sent[-1][6]), ('sl', True))
        a.exchange.reply = dict(status='ok', response=dict(data=dict(statuses=[dict(error='Insufficient margin to place order. asset=110001')])))
        r = a.submit(dict(cid='c3', symbol='xyz:NVDA', side='buy', qty='1', price='181', reduceOnly=False, tif='IOC'))
        self.assertEqual(r['status'], 'rejected')
        self.assertTrue(r['warning'].startswith('Hyperliquid 拒单：Insufficient margin to place order.'))
        self.assertIn('当前 xyz 可用 50.00 USDC：请先在 Hyperliquid 把 USDC 划转到 xyz 再下单', r['warning'])
        self.assertNotIn('自动', r['warning'])
        r = a.submit(dict(cid='c4', symbol='BTC', side='buy', qty='.01', price='100000', reduceOnly=False, tif='IOC'))
        self.assertNotIn('xyz', r['warning'], 'native perps get no HIP-3 hint')
        a.exchange.reply = dict(status='err', response='User or API Wallet 0xabc does not exist.')
        self.assertEqual(a.submit(dict(cid='c5', symbol='xyz:GOLD', side='buy', qty='.01', price='4300', reduceOnly=False, tif='IOC'))['warning'],
                         'Hyperliquid 拒单：User or API Wallet 0xabc does not exist.')

    def test_hl_only_standard_mode_opens(self):
        a = self.hl_with_xyz()
        s = a.snapshot(1)
        self.assertEqual((s['availableByDex'], s['openBlocked']), ({'': 800, 'xyz': 50}, None))
        for mode, shown in (('unifiedAccount', '统一账户'), ('portfolioMargin', '组合保证金'), ('default', '未明确设置'),
                            ('dexAbstraction', 'DEX abstraction'), ('somethingNew', 'somethingNew'), (RuntimeError('down'), '无法确认')):
            a.info.mode = mode
            sent = len(a.exchange.sent)
            with self.subTest(mode=mode):
                with self.assertRaises(TradeError) as caught:
                    a.prepare('xyz:NVDA', 3)
                self.assertIn(shown, str(caught.exception))
                self.assertIn('撤单和平仓不受影响', str(caught.exception))
                self.assertEqual(len(a.exchange.sent), sent, 'no leverage change, no transfer, no mode switch')
                self.assertIn(shown, a.snapshot(1)['openBlocked'])
                a.cancel('xyz:GOLD', '7')  # cancels and reduce-only orders do not consult the mode
                a.exchange.reply = dict(status='ok', response=dict(data=dict(statuses=[dict(resting=dict(oid=9))])))
                self.assertEqual(a.submit(dict(cid='c9', symbol='xyz:NVDA', side='buy', qty='2', price='181', reduceOnly=True, tif='IOC'))['status'], 'open')

    def test_hl_new_listing_after_start_is_refused_before_any_intent(self):
        a = self.hl_with_xyz()
        a.exchange.info.name_to_coin = {'BTC': 'BTC'}
        with self.assertRaises(TradeError) as caught:
            a.metadata('xyz:NVDA')
        self.assertIn('重启交易服务', str(caught.exception))

    def test_hl_precision(self):
        for price, decimals, expected in [(12345, 3, '1'), (.123456, 3, '0.001'), (123.456, 2, '0.01'), (100001, 0, '1')]:
            self.assertEqual(hl_tick(price, decimals), expected)

    def test_binance_pending_orders_reserve_at_mark(self):
        a = Binance('fake', 'fake')
        def call(method, path, params=None):
            if path.endswith('/account'):
                return dict(totalMarginBalance='1000', availableBalance='900')
            if path.endswith('/dual'):
                return dict(dualSidePosition=False)
            if path.endswith('/multiAssetsMargin'):
                return dict(multiAssetsMargin=False)
            if path.endswith('/positionRisk'):
                return [dict(symbol='BTCUSDT', positionAmt='0', markPrice='100')]
            if path.endswith('/openOrders'):
                return [dict(symbol='BTCUSDT', orderId=2, side='BUY', price='1', origQty='1', type='LIMIT')]
            return []
        a.call = call
        self.assertEqual(a.snapshot(1)['orders'][0]['markPrice'], 100)

    def test_hl_fraction_fill_is_decimal_exact(self):
        class Info:
            def query_order_by_cloid(self, *args):
                return dict(status='order', order=dict(status='filled', order=dict(oid=1, timestamp=1)))
        a = Hyperliquid.__new__(Hyperliquid)
        a.account, a.info, a.cloid = 'fake', Info(), lambda cid: cid
        a.fills_since = lambda _: [dict(oid=1, sz='.1', px='100', fee='0'), dict(oid=1, sz='.2', px='100', fee='0')]
        self.assertEqual(a.query('BTC', 'fake')['filled'], .3)
        a.fills_since = lambda _: []
        self.assertEqual(a.query('BTC', 'fake')['status'], 'uncertain')

    def test_binance_trigger_fill_confirmed_from_actual_order(self):
        a = Binance('fake', 'fake')
        calls = []
        def call(method, path, params):
            calls.append((path, params))
            if path.endswith('/algoOrder'):
                return dict(algoId=12, algoStatus='FINISHED', actualOrderId='123', actualQty='5', actualPrice='100')
            return dict(orderId=123, status='FILLED', executedQty='2', avgPrice='100')
        a.call = call
        result = a.query('BTC', 'fake-stop', trigger=True)
        self.assertEqual(result['filled'], 2)
        self.assertEqual(result['id'], 'algo:12')
        self.assertEqual(calls[-1][1]['orderId'], '123')


    def test_portfolio_routes_signed_calls_to_papi(self):
        a = BinancePortfolio('fake', 'fake')
        self.assertEqual(a.base, 'https://fapi.binance.com')
        self.assertEqual(a.signed_base, 'https://papi.binance.com')
        calls = []
        def call(method, path, params):
            calls.append((method, path, params))
            if 'algo' in path:
                return dict(algoId=77, algoStatus='NEW')
            if method == 'GET':
                return dict(orderId=5, status='FILLED', executedQty='2', avgPrice='100.5')
            return dict(orderId=5, status='FILLED', executedQty='2', cumQty='2', price='101')  # PM: no avgPrice
        a.call = call
        plan = dict(cid='sh9', symbol='BTC', side='buy', qty='2', price='101', reduceOnly=False, tif='IOC')
        r = a.submit(plan)
        self.assertEqual((r['filled'], r['price']), (2, 100.5))
        self.assertEqual(calls[0][1], '/papi/v1/um/order')
        self.assertEqual(calls[0][2]['newOrderRespType'], 'RESULT')
        self.assertEqual(calls[1][:2], ('GET', '/papi/v1/um/order'))
        self.assertEqual(calls[1][2], {'symbol': 'BTCUSDT', 'orderId': 5})
        plan.update(trigger='sl', reduceOnly=True, side='sell')
        self.assertEqual(a.submit(plan)['id'], 'algo:77')
        self.assertEqual(calls[2][1], '/papi/v1/um/algo/order')
        self.assertEqual((calls[2][2]['algoType'], calls[2][2]['type'], calls[2][2]['triggerPrice'], calls[2][2]['reduceOnly']),
                         ('CONDITIONAL', 'STOP_MARKET', '101', 'true'))
        a.cancel('BTC', 'algo:77')
        self.assertEqual(calls[3], ('DELETE', '/papi/v1/um/algo/order', {'algoId': '77'}))
        a.cancel('BTC', '5')
        self.assertEqual(calls[4], ('DELETE', '/papi/v1/um/order', {'symbol': 'BTCUSDT', 'orderId': '5'}))

    def test_portfolio_fill_without_price_stays_unpriced_when_readback_fails(self):
        a = BinancePortfolio('fake', 'fake')
        def call(method, path, params):
            if method == 'GET':
                raise ExchangeFailure(-1007)
            return dict(orderId=5, status='FILLED', executedQty='2')
        a.call = call
        r = a.submit(dict(cid='sh9', symbol='BTC', side='buy', qty='2', price='101', reduceOnly=False, tif='IOC'))
        self.assertEqual((r['filled'], r['price']), (2, 0))  # engine treats this as uncertain

    def test_portfolio_prepare_skips_isolated_but_checks_mode_and_leverage(self):
        a = BinancePortfolio('fake', 'fake')
        paths = []
        def call(method, path, params=None):
            paths.append(path)
            if path.endswith('/dual'):
                return dict(dualSidePosition=False)
            if path.endswith('/leverageBracket'):
                return [dict(brackets=[dict(initialLeverage=20)])]
            if path.endswith('/leverage'):
                return dict(leverage=3)
            return [dict(symbol='BTCUSDT', positionAmt='0', leverage='3', positionSide='BOTH')]
        a.call = call
        a.prepare('BTC', 3)
        self.assertTrue(all(p.startswith('/papi/') for p in paths))
        self.assertFalse(any('marginType' in p for p in paths))
        a.call = lambda *args: {'dualSidePosition': True}
        with self.assertRaises(TradeError):
            a.prepare('BTC', 3)

    def test_portfolio_snapshot_income_paging_and_algo_query(self):
        a = BinancePortfolio('fake', 'fake')
        income_calls = []
        def call(method, path, params=None):
            if path == '/papi/v1/account':
                return dict(accountEquity='1200', totalAvailableBalance='800')
            if path.endswith('/dual'):
                return dict(dualSidePosition=False)
            if path.endswith('/positionRisk'):
                return [dict(symbol='ETHUSDT', positionAmt='-1', markPrice='2000', entryPrice='2100', unRealizedProfit='100',
                             liquidationPrice='0', leverage='3', positionSide='BOTH')]
            if path == '/papi/v1/um/openOrders':
                return []
            if path == '/papi/v1/um/algo/openAlgoOrders':
                return [dict(symbol='ETHUSDT', algoId=8, side='BUY', triggerPrice='2200', price='0', quantity='1', reduceOnly=True,
                             orderType='STOP_MARKET', clientAlgoId='shx', createTime=1)]
            if path.endswith('/income'):
                income_calls.append(params)
                if params['startTime'] == 0:  # full page, last row repeats at the boundary
                    return [dict(incomeType='REALIZED_PNL', tranId=i, income='-1', asset='USDT', time=i // 2) for i in range(1000)]
                return [dict(incomeType='REALIZED_PNL', tranId=999, income='-1', asset='USDT', time=499),
                        dict(incomeType='REALIZED_PNL', tranId=1000, income='-1', asset='USDT', time=500)]
            raise AssertionError(path)
        a.call = call
        s = a.snapshot(0)
        self.assertEqual((s['equity'], s['availableBalance'], s['realized']), (1200, 800, -1001))
        self.assertEqual(income_calls[1]['startTime'], 499)
        self.assertNotIn('page', income_calls[0])
        self.assertNotIn('incomeType', income_calls[0])
        self.assertEqual(s['positions'][0]['side'], 'short')
        self.assertEqual((s['orders'][0]['id'], s['orders'][0]['price']), ('algo:8', 2200))
        self.assertTrue(s['orders'][0]['reduceOnly'])

        calls = []
        def triggered(method, path, params=None):
            calls.append((path, params))
            if path.endswith('/algo/algoOrder'):
                return dict(algoId=8, algoStatus='FINISHED', actualOrderId='99', actualPrice='2200')
            return dict(orderId=99, status='FILLED', executedQty='1', avgPrice='2200')
        a.call = triggered
        r = a.query('ETH', 'shx', trigger=True)
        self.assertEqual((r['id'], r['status'], r['filled']), ('algo:8', 'filled', 1))
        self.assertEqual(calls[0][1], {'clientAlgoId': 'shx'})
        self.assertEqual(calls[1][1], {'symbol': 'ETHUSDT', 'orderId': '99'})
        a.call = lambda *args: (_ for _ in ()).throw(ExchangeFailure(-2013))
        self.assertIsNone(a.query('ETH', 'shx', trigger=True))

    def test_portfolio_income_counts_every_pnl_type_and_never_transfers(self):
        a = BinancePortfolio('fake', 'fake')
        pages = {
            0: [dict(incomeType='TRANSFER', tranId=7, income='1000', asset='USDT', time=1),
                dict(incomeType='TRANSFER', tranId=8, income='5', asset='BNB', time=1),  # excluded type: asset irrelevant
                dict(incomeType='WELCOME_BONUS', tranId=9, income='50', asset='USDT', time=2),
                dict(incomeType='COMMISSION_REBATE', tranId=10, income='3', asset='USDT', time=2),
                dict(incomeType='REALIZED_PNL', tranId=7, income='-199', asset='USDT', time=3),   # same tranId, other type
                dict(incomeType='SPECIAL_FUNDING_FEE', tranId=1, income='-2', asset='USDT', time=4)]
               + [dict(incomeType='FUNDING_FEE', tranId=100 + i, income='0', asset='USDT', time=5) for i in range(994)],
            5: [dict(incomeType='FUNDING_FEE', tranId=1093, income='0', asset='USDT', time=5),  # boundary repeat
                dict(incomeType='INSURANCE_CLEAR', tranId=2, income='-1', asset='USDT', time=6)],
        }
        a.call = lambda method, path, params: pages[params['startTime']] if path == '/papi/v1/um/income' else self.fail(path)
        self.assertEqual(a.income(0), -202)
        a.call = lambda method, path, params: [dict(incomeType='COMMISSION', tranId=1, income='-1', asset='BNB', time=1)]
        with self.assertRaises(TradeError):
            a.income(0)  # a PnL row in another asset cannot be valued
        a.call = lambda method, path, params: [dict(incomeType='COMMISSION', tranId=i, income='0', asset='USDT', time=1) for i in range(1000)]
        with self.assertRaises(TradeError):
            a.income(1)  # a full page inside one millisecond cannot prove completeness

    def test_portfolio_config_requires_mainnet(self):
        env = dict(BINANCE_TRADE_API_KEY='k', BINANCE_TRADE_API_SECRET='s', BINANCE_TRADE_ACCOUNT='portfolio')
        with self.assertRaises(TradeError):
            configured_adapters(env)
        self.assertIsInstance(configured_adapters({**env, 'BINANCE_TRADE_TESTNET': 'false'})['binance'], BinancePortfolio)


if __name__ == '__main__':
    unittest.main()

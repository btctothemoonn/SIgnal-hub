"""Offline contract tests. Linux additionally exercises real HTTPx over loopback."""
import asyncio
from contextlib import closing
from copy import deepcopy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parent

def load_core():
    path = ROOT / 'x-owned-reader-bridge-core.py'
    if not path.exists():
        raise AssertionError('Owned reader parsing and request guards are not implemented')
    spec = importlib.util.spec_from_file_location('owned_reader_core', path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module

def load_bridge():
    spec=importlib.util.spec_from_file_location('owned_reader_bridge',ROOT/'x-owned-reader-bridge.py')
    module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module

def tweet(identifier='100', date='Sun Oct 04 00:00:00 +0000 2026', username='Alice', user_id='7', **extra):
    return {'__typename': 'Tweet', 'rest_id': identifier,
      'core': {'user_results': {'result': {'rest_id': user_id, 'core': {'screen_name': username, 'name': username}, 'avatar': {'image_url': 'https://pbs.twimg.com/a.jpg'}}}},
      'legacy': {'id_str': identifier, 'user_id_str': user_id, 'created_at': date, 'full_text': 'body '+identifier,
                 'favorite_count': 2, 'reply_count': 3, 'retweet_count': 4, 'quote_count': 5, 'entities': {'hashtags': []}, **extra}}

def item(result, pinned=False):
    content = {'itemType': 'TimelineTweet', 'tweetDisplayType': 'Tweet', 'tweet_results': {'result': result}}
    if pinned: content['socialContext'] = {'contextType': 'Pin', 'type': 'TimelineGeneralContext'}
    return {'entryId': 'tweet-'+result['rest_id'], 'content': {'entryType': 'TimelineTimelineItem', 'itemContent': content}}

def cursor(value='next'):
    return {'entryId': 'cursor-bottom-0', 'content': {'entryType': 'TimelineTimelineCursor', 'cursorType': 'Bottom', 'value': value}}

def page(entries, terminate=False):
    instructions = [{'type': 'TimelineAddEntries', 'entries': entries}]
    if terminate: instructions.append({'type': 'TimelineTerminateTimeline', 'direction': 'Bottom'})
    return {'data': {'user': {'result': {'timeline_v2': {'timeline': {'instructions': instructions}}}}}}

def conversation(results, focal=None):
    content = {'entryType': 'TimelineTimelineModule', 'displayType': 'VerticalConversation',
               'metadata': {'conversationMetadata': {'allTweetIds': [r['rest_id'] for r in results]}},
               'items': [{'entryId': 'profile-conversation-999-tweet-'+r['rest_id'], 'item': {'itemContent': {'itemType': 'TimelineTweet', 'tweetDisplayType': 'Tweet', 'tweet_results': {'result': r}}}} for r in results]}
    if focal: content['metadata']['conversationMetadata']['focalTweetId'] = focal
    return {'entryId': 'profile-conversation-999', 'content': content}

def detail(result, extras=None):
    return {'data': {'threaded_conversation_with_injections_v2': {'instructions': [{'type':'TimelineAddEntries','entries':[item(result),*(extras or [])]}]}}}

def visibility_item(result):
    entry=item(result); child=deepcopy(result); child.pop('__typename',None)
    entry['content']['itemContent']['tweet_results']['result']={'__typename':'TweetWithVisibilityResults','tweet':child}
    return entry

def subscriber_item(result):
    entry=item(result)
    entry['content']['itemContent']['tweet_results']['result']={
        '__typename':'TweetPreviewDisplay','tweet':{'rest_id':result['rest_id'],'core':deepcopy(result['core']),'created_at':result['legacy']['created_at'],'text':'partial subscriber body…'},
        'cta':{'title':'Subscribe to unlock','url':{'url':'https://x.com/'+result['core']['user_results']['result']['core']['screen_name']+'/superfollows/subscribe','urlType':'ExternalUrl'}}}
    return entry

def subscriber_detail(result):
    body=detail(result); body['data']['threaded_conversation_with_injections_v2']['instructions'][0]['entries'][0]=subscriber_item(result)
    return body

def tombstone_item(identifier, text='This Post was deleted by the Post author. Learn more', style='timeline'):
    if style=='timeline':
        item_content={'itemType':'TimelineTombstone','__typename':'TimelineTombstone','tombstoneDisplayType':'Inline','tombstoneInfo':{'text':text,'richText':{'text':text}}}
    else:
        item_content={'itemType':'TimelineTweet','tweetDisplayType':'Tweet','tweet_results':{'result':{'__typename':'TweetTombstone','tombstone':{'__typename':'TextTombstone','text':{'text':text}}}}}
    return {'entryId':'tweet-'+identifier,'content':{'entryType':'TimelineTimelineItem','itemContent':item_content}}

def tombstone_detail(identifier, text='This Post was deleted by the Post author. Learn more', style='timeline'):
    return {'data':{'threaded_conversation_with_injections_v2':{'instructions':[{'type':'TimelineAddEntries','entries':[tombstone_item(identifier,text,style)]}]}}}

# Sanitized production UserTweets response. No protected/suspended reason was supplied.
UNAVAILABLE = {"data":{"user":{"result":{"__typename":"UserUnavailable"}}}}

class Parsing(unittest.TestCase):
    def setUp(self): self.c = load_core()
    def parse(self, body): return self.c.parse_timeline_page(body, 'Alice', '7', '2026-10-03T00:00:00Z', '2026-10-04T01:00:00Z')
    def test_more_than_twenty_standalone_roots_are_not_truncated(self):
        parsed = self.parse(page([item(tweet(str(100+i))) for i in range(27)] + [cursor()]))
        self.assertEqual(len(parsed['tweets']), 27)
        self.assertEqual(parsed['tweets'][0]['evidence']['selection'], 'standalone')
        self.assertFalse(parsed['complete'])
    def test_nested_quote_is_context_and_complete_note_text_wins(self):
        original = tweet(); original['note_tweet'] = {'note_tweet_results': {'result': {'text': 'full long form body'}}}
        original['quoted_status_result'] = {'result': tweet('99', username='Other', user_id='8')}
        parsed = self.parse(page([item(original), cursor('')]))
        self.assertEqual([r['feedItem']['id'] for r in parsed['tweets']], ['100'])
        feed = parsed['tweets'][0]['feedItem']
        self.assertEqual(feed['text'], 'full long form body')
        self.assertEqual(feed['quotedTweet']['id'], '99')
        self.assertEqual(feed['quotedTweet']['contentSource'], 'owned-reader')
        self.assertTrue(feed['contentComplete'])
        self.assertEqual(feed['origin'], 'watch')
        self.assertTrue(parsed['complete'])
    def test_private_quote_context_does_not_reject_public_root(self):
        root=tweet(); quote=tweet('99',username='Other',user_id='8')
        quote['core']['user_results']['result']['privacy']={'protected':True}
        root['quoted_status_result']={'result':quote}
        parsed=self.parse(page([item(root),cursor('')]))
        self.assertTrue(parsed['complete'])
        self.assertEqual([event['feedItem']['id'] for event in parsed['tweets']],['100'])
    def test_canonical_private_root_cannot_be_public_audit_evidence(self):
        root=tweet(); root['core']['user_results']['result']['privacy']={'protected':True}
        with self.assertRaisesRegex(ValueError,'protected_account'):
            self.c.canonical_tweet(detail(root),'100')
    def test_quote_revision_is_its_own_edit_proof(self):
        root=tweet(); root['edit_control']={'edit_tweet_ids':['98','100']}
        quoted=tweet('99',username='Other',user_id='8'); root['quoted_status_result']={'result':quoted}
        quote=self.parse(page([item(root),cursor('')]))['tweets'][0]['feedItem']['quotedTweet']
        self.assertNotIn('contentVersion',quote)
        quoted['edit_control']={'edit_tweet_ids':['97','99']}
        quote=self.parse(page([item(root),cursor('')]))['tweets'][0]['feedItem']['quotedTweet']
        self.assertEqual(quote['contentVersion'],'99'); self.assertTrue(quote['contentComplete'])
    def test_explicit_focal_selects_only_reply_and_keeps_parent_context(self):
        parent, reply = tweet('90'), tweet('100', in_reply_to_status_id_str='90', in_reply_to_screen_name='Alice')
        parsed = self.parse(page([conversation([parent, reply], '100'), cursor('')]))
        self.assertEqual([r['feedItem']['id'] for r in parsed['tweets']], ['100'])
        self.assertEqual(parsed['tweets'][0]['feedItem']['quotedTweet']['relation'], 'reply')
        self.assertEqual(parsed['tweets'][0]['feedItem']['quotedTweet']['id'], '90')
        self.assertEqual(parsed['tweets'][0]['evidence']['selection'], 'focal')
        self.assertEqual(parsed['tweets'][0]['feedItem']['eventType'],'NEW_TWEET_REPLY')
    def test_unknown_same_author_conversation_quarantines_even_with_termination(self):
        parsed = self.parse(page([conversation([tweet('90'), tweet('100')]), cursor('')]))
        self.assertEqual(parsed['tweets'], [])
        self.assertFalse(parsed['complete'])
        self.assertEqual(parsed['reason'], 'unknown_conversation_module')
    def test_quarantined_module_records_shape_only(self):
        with tempfile.TemporaryDirectory() as directory:
            gate=self.c.RequestGate(Path(directory)/'cooldown.json')
            previous=self.c.DIAGNOSTIC_SINK; self.c.DIAGNOSTIC_SINK=gate.record_structure
            try: parsed=self.parse(page([conversation([tweet('90'),tweet('100')]),cursor('')]))
            finally: self.c.DIAGNOSTIC_SINK=previous
            self.assertEqual(parsed['reason'],'unknown_conversation_module')
            line=(Path(directory)/'owned-reader-pause-diagnostics.jsonl').read_text(encoding='utf-8').strip()
            record=json.loads(line)
            self.assertEqual(record['kind'],'conversation_module_quarantined')
            self.assertEqual(record['username'],'Alice')
            self.assertEqual(record['displayType'],'VerticalConversation')
            self.assertFalse(record['hasFocal'])
            self.assertEqual(record['itemCount'],2)
            for secret in ('body 90','body 100','"90"','"100"','pbs.twimg.com'): self.assertNotIn(secret,line)
    def test_parser_without_sink_records_nothing(self):
        self.assertIsNone(self.c.DIAGNOSTIC_SINK)
        parsed=self.parse(page([conversation([tweet('90'),tweet('100')]),cursor('')]))
        self.assertEqual(parsed['reason'],'unknown_conversation_module')
    def test_explicit_focal_old_conversation_never_proves_profile_boundary(self):
        old=tweet('90','Thu Oct 01 00:00:00 +0000 2026')
        parsed=self.parse(page([conversation([old],'90'),cursor()]))
        self.assertEqual(parsed['quarantined'],0); self.assertFalse(parsed['boundary']); self.assertFalse(parsed['complete'])
    def test_old_pin_cannot_end_scan(self):
        parsed = self.parse(page([item(tweet('80', 'Thu Oct 01 00:00:00 +0000 2026'), pinned=True), item(tweet()), cursor()]))
        self.assertFalse(parsed['complete'])
        self.assertEqual([r['feedItem']['id'] for r in parsed['tweets']], ['100'])
    def test_non_pinned_old_root_proves_time_boundary(self):
        parsed = self.parse(page([item(tweet()), item(tweet('80', 'Thu Oct 01 00:00:00 +0000 2026')), cursor()]))
        self.assertTrue(parsed['complete'])
    def test_empty_without_explicit_termination_is_incomplete(self):
        self.assertFalse(self.parse(page([]))['complete'])
        self.assertTrue(self.parse(page([], terminate=True))['complete'])
        self.assertTrue(self.parse(page([cursor('')]))['complete'])
    def test_wrong_author_preview_retweet_and_missing_structure_do_not_complete(self):
        preview = {'__typename': 'TweetPreviewDisplay', 'rest_id': '101', 'tweet': tweet('101')}
        original = tweet(); original['legacy']['retweeted_status_result'] = {'result': tweet('99')}
        parsed = self.parse(page([item(tweet('102', user_id='9')), item(preview), item(original), cursor('')]))
        self.assertEqual(parsed['tweets'], [])
        self.assertFalse(parsed['complete'])
        self.assertGreater(parsed['quarantined'], 0)
        self.assertFalse(self.parse({'data': {}})['complete'])
    def test_truncated_body_and_unknown_note_structure_are_quarantined(self):
        result = tweet(truncated=True)
        self.assertFalse(self.parse(page([item(result), cursor('')]))['complete'])
        result = tweet(); result['note_tweet'] = {'note_tweet_results': {'result': None}}
        self.assertEqual(self.parse(page([item(result), cursor('')]))['tweets'], [])
    def test_media_and_edit_version_preserved_without_raw_response(self):
        result = tweet(); result['legacy']['extended_entities'] = {'media': [{'type': 'photo', 'media_url_https': 'https://pbs.twimg.com/photo.jpg', 'original_info': {'width': 800, 'height': 600}}]}
        result['edit_control'] = {'edit_tweet_ids': ['98', '100']}
        feed = self.parse(page([item(result), cursor('')]))['tweets'][0]['feedItem']
        self.assertEqual(feed['media'][0]['kind'], 'image')
        self.assertEqual(feed['media'][0]['width'], 800)
        self.assertEqual(feed['contentVersion'], '100')
        self.assertNotIn('raw', feed)
    def test_explicit_visibility_wrapper_with_untyped_full_child_is_supported(self):
        root=tweet(); quoted=tweet('99',username='Other',user_id='8')
        quoted.pop('__typename'); root['quoted_status_result']={'result':{'__typename':'TweetWithVisibilityResults','tweet':quoted}}
        parsed=self.parse(page([visibility_item(root),cursor('')]))
        self.assertTrue(parsed['complete']); self.assertEqual(parsed['quarantined'],0)
        self.assertEqual(parsed['tweets'][0]['feedItem']['text'],'body 100')
        self.assertEqual(parsed['tweets'][0]['feedItem']['quotedTweet']['text'],'body 99')
        canonical=detail(root)
        canonical['data']['threaded_conversation_with_injections_v2']['instructions'][0]['entries'][0]=visibility_item(root)
        self.assertEqual(self.c.canonical_tweet(canonical,'100')['text'],'body 100')
    def test_visibility_wrapper_does_not_promote_untyped_partial_or_unavailable_children(self):
        for change in ('untyped','missing_id','missing_author','missing_body','truncated','unavailable','preview'):
            with self.subTest(change=change):
                entry=visibility_item(tweet()); raw=entry['content']['itemContent']['tweet_results']['result']; child=raw['tweet']
                if change=='untyped': entry['content']['itemContent']['tweet_results']['result']=child
                elif change=='missing_id': child['legacy'].pop('id_str')
                elif change=='missing_author': child.pop('core')
                elif change=='missing_body': child['legacy'].pop('full_text')
                elif change=='truncated': child['legacy']['truncated']=True
                elif change=='unavailable': child['__typename']='TweetUnavailable'
                else: raw['__typename']='TweetPreviewDisplay'
                parsed=self.parse(page([entry,cursor('')]))
                self.assertFalse(parsed['complete']); self.assertEqual(parsed['tweets'],[])
    def test_untyped_old_visibility_pin_cannot_supply_time_boundary(self):
        entry=visibility_item(tweet('80','Thu Oct 01 00:00:00 +0000 2026'))
        entry['content']['itemContent']['socialContext']={'contextType':'Pin'}
        parsed=self.parse(page([entry,item(tweet()),cursor()]))
        self.assertEqual(parsed['quarantined'],0); self.assertFalse(parsed['boundary']); self.assertFalse(parsed['complete'])
    def test_complete_long_note_in_visibility_wrapper_overrides_truncated_legacy(self):
        root=tweet(truncated=True); root['note_tweet']={'note_tweet_results':{'result':{'text':'complete long note body'}}}
        expected=self.c.tweet_feed(root)
        parsed=self.parse(page([visibility_item(root),cursor('')]))
        self.assertTrue(parsed['complete']); self.assertEqual(parsed['tweets'][0]['feedItem']['text'],expected['text'])
        body=detail(root); body['data']['threaded_conversation_with_injections_v2']['instructions'][0]['entries'][0]=visibility_item(root)
        self.assertEqual(self.c.canonical_tweet(body,'100')['text'],'complete long note body')
    def test_visibility_wrapper_with_malformed_note_cannot_use_truncated_legacy(self):
        for note in (None,{}, {'note_tweet_results':{'result':None}}, {'note_tweet_results':{'result':{'text':None}}}):
            root=tweet(truncated=True); root['note_tweet']=note
            parsed=self.parse(page([visibility_item(root),cursor('')]))
            self.assertFalse(parsed['complete']); self.assertEqual(parsed['tweets'],[])

class Scanning(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self): self.c = load_core()
    async def test_unavailable_author_never_looks_like_a_success_or_a_structural_failure(self):
        account={'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        for profile,reason in [(UNAVAILABLE['data']['user']['result'],'unknown'),
                               ({'__typename':'UserUnavailable','reason':'Suspended'},'suspended'),
                               ({'__typename':'UserUnavailable','reason':'NotFound'},'not_found'),
                               ({'__typename':'UserUnavailable','reason':'secret string'},'unknown'),
                               ({'__typename':'User','rest_id':'7','core':{'screen_name':'ALICE'},'privacy':{'protected':True}},'protected')]:
            with self.subTest(reason=reason):
                calls=[]
                async def resolve(a): return a
                async def fetch(a,kind,cursor):
                    calls.append(kind)
                    return {'data':{'user':{'result':profile}}}
                result=(await self.c.scan_cycle([account],resolve,fetch))[0]
                self.assertEqual(result['reason'],'account_unavailable')
                self.assertEqual(result['unavailableReason'],reason)
                self.assertFalse(result['complete'])
                self.assertEqual(calls,['posts'])
                self.assertEqual(result['quarantined'],0)
        for invalid in ({'data':{}},{'data':{'user':{'result':{'__typename':'User','reason':'Suspended'}}}}):
            parsed=self.c.parse_timeline_page(invalid,'Alice','7',account['fromAt'],account['throughAt'])
            self.assertEqual(parsed['reason'],'timeline_structure_unrecognized')

    async def test_cached_id_rejects_foreign_or_unverified_profiles_before_unavailability(self):
        account={'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        protected={'__typename':'User','privacy':{'protected':True}}
        for profile in (
            {**protected,'rest_id':'9','core':{'screen_name':'Bob'}},
            {**protected,'rest_id':'9','core':{'screen_name':'Alice'}},
            {**protected,'rest_id':'7','legacy':{'screen_name':'Bob'}},
            {**protected,'rest_id':'7','core':{'screen_name':'Alice'},'legacy':{'screen_name':'Bob'}},
            {**protected,'rest_id':'7','screen_name':'Bob'},
            protected,
            {'__typename':'UserUnavailable','rest_id':'9'},
            {'__typename':'UserUnavailable','core':{'screen_name':'Bob'}},
            {'__typename':'UserSuspended','rest_id':None},
        ):
            with self.subTest(profile=profile):
                async def fetch(cur): return {'data':{'user':{'result':profile}}}
                result=await self.c.scan_account(fetch,account)
                self.assertEqual(result['reason'],'author_mismatch')
                self.assertNotIn('unavailableReason',result)
                self.assertFalse(result['complete'])

    async def test_explicit_unavailable_with_user_error_still_requires_matching_identity(self):
        for code in (50,63):
            for path in ({},{'path':['user','result']}):
                with self.subTest(code=code,path=path):
                    user={'__typename':'UserUnavailable','rest_id':'9','core':{'screen_name':'Bob'}}
                    body={'data':{'user':{'result':user}},'errors':[{'message':'Unavailable','code':code,**path}]}
                    result=self.c.parse_timeline_page(body,'Alice','7','2026-10-03T00:00:00Z','2026-10-04T01:00:00Z')
                    self.assertEqual(result['reason'],'author_mismatch')
                    self.assertNotIn('unavailableReason',result)

    async def test_only_protected_roots_of_the_requested_author_can_defer_an_account(self):
        account={'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        roots=[tweet('111'),tweet('112'),tweet('113',username='Other',user_id='9')]
        for root in roots: root['core']['user_results']['result']['privacy']={'protected':True}
        wrong_name=deepcopy(roots[0])
        wrong_name['core']['user_results']['result']['legacy']={'screen_name':'Bob'}
        wrong_id=deepcopy(roots[0])
        wrong_id['legacy']['user_id_str']='9'
        for entries,reason in [([item(roots[0]),item(roots[1])],'account_unavailable'),
                               ([item(wrong_name)],'unparsed_entry'),
                               ([item(wrong_id)],'unparsed_entry'),
                               ([item(roots[2])],'unparsed_entry'),
                               ([{'entryId':'new-module'},item(roots[0])],'unparsed_entry')]:
            with self.subTest(reason=reason):
                async def fetch(cur): return page([*entries,cursor('')])
                result=await self.c.scan_account(fetch,account)
                self.assertEqual(result['reason'],reason)
                self.assertFalse(result['complete'])

    async def test_retries_use_only_spare_budget_after_normal_replies(self):
        account={'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        calls=[]; completed=[]
        async def resolve(a): return a
        async def fetch(a,kind,cursor):
            calls.append((a['username'],kind))
            return UNAVAILABLE if a['username']=='Bob' else page([],terminate=True)
        await self.c.scan_cycle([{**account,'username':'Bob','purpose':'retry'},account],resolve,fetch,on_complete=completed.append)
        self.assertEqual(calls,[('Alice','posts'),('Alice','replies'),('Bob','posts')])
        self.assertEqual(completed[-1]['reason'],'account_unavailable')

    async def test_five_pages_without_boundary_cannot_claim_coverage(self):
        seen = []
        async def fetch(cur):
            seen.append(cur)
            return page([item(tweet(str(100+len(seen)))), cursor('p'+str(len(seen)))])
        result = await self.c.scan_account(fetch, {'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}, 5)
        self.assertEqual(len(seen), 5)
        self.assertEqual(result['accepted'], 5)
        self.assertFalse(result['complete'])
        self.assertEqual(result['reason'], 'page_limit_reached')
    async def test_valid_second_page_boundary_complete_and_deduplicated(self):
        bodies = [page([item(tweet()), cursor('p1')]), page([item(tweet()), item(tweet('80','Thu Oct 01 00:00:00 +0000 2026')), cursor('p2')])]
        async def fetch(cur): return bodies.pop(0)
        result = await self.c.scan_account(fetch, {'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}, 5)
        self.assertTrue(result['complete'])
        self.assertEqual(result['accepted'], 1)
        self.assertEqual(result['pages'], 2)
    async def test_cursor_loop_stops_before_page_limit(self):
        async def fetch(cur): return page([item(tweet()), cursor('same')])
        result = await self.c.scan_account(fetch, {'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}, 5)
        self.assertFalse(result['complete']); self.assertEqual(result['pages'], 2)
        self.assertEqual(result['reason'], 'cursor_stalled')
    async def test_posts_complete_with_independent_unknown_reply_coverage(self):
        queries=[]
        async def fetch(kind,cur):
            queries.append(kind)
            return page([item(tweet()),cursor('')]) if kind=='posts' else page([conversation([tweet('90'),tweet('100')]),cursor('')])
        result=await self.c.scan_coverage(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5)
        self.assertTrue(result['complete']); self.assertFalse(result['replyCoverageComplete'])
        self.assertEqual(result['coverageKind'],'posts-and-quotes'); self.assertEqual(result['replyReason'],'unknown_conversation_module')
        self.assertEqual(queries,['posts','replies'])
    async def test_posts_use_shared_five_page_budget_before_replies(self):
        queries=[]
        async def fetch(kind,cur):
            queries.append(kind)
            return page([item(tweet()),cursor('' if len(queries)==5 else str(len(queries)))])
        result=await self.c.scan_coverage(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5)
        self.assertTrue(result['complete']); self.assertFalse(result['replyCoverageComplete'])
        self.assertEqual(result['replyReason'],'reply_page_budget_unavailable')
        self.assertEqual(queries,['posts']*5); self.assertEqual(result['pages'],5)
    async def test_unknown_conversation_resolves_only_canonical_ids_with_original_dates(self):
        parent=tweet('90','Thu Oct 01 00:00:00 +0000 2026'); reply=tweet('100',in_reply_to_status_id_str='90')
        async def fetch(cur): return page([conversation([parent,reply]),cursor('')])
        requests=[]
        async def canonical(identifier):
            requests.append(identifier); return detail(parent if identifier=='90' else reply)
        result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5,fetch_detail=canonical)
        self.assertTrue(result['complete']); self.assertEqual(requests,['100'])
        self.assertEqual(result['accepted'],1); event=result['tweets'][0]
        self.assertEqual(event['feedItem']['createdAt'],'2026-10-04T00:00:00Z')
        self.assertEqual(event['evidence']['requestedTweetId'],'100')
        self.assertEqual(event['evidence']['requestKind'],'TweetDetail')
    async def test_canonical_skips_inline_proven_foreign_and_out_of_window_module_ids(self):
        old=tweet('90','Thu Oct 01 00:00:00 +0000 2026'); foreign=tweet('91',username='Other',user_id='8'); focal=tweet('100')
        async def fetch(cur): return page([conversation([old,foreign,focal]),cursor('')])
        requests=[]
        async def canonical(identifier): requests.append(identifier); return detail(focal)
        result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5,fetch_detail=canonical)
        self.assertTrue(result['complete']); self.assertEqual(requests,['100']); self.assertEqual(result['accepted'],1)
    def test_out_of_window_unknown_module_does_not_supply_boundary_evidence(self):
        old=tweet('90','Thu Oct 01 00:00:00 +0000 2026')
        parsed=self.c.parse_timeline_page(page([conversation([old]),cursor()]),'Alice','7','2026-10-03T00:00:00Z','2026-10-04T01:00:00Z')
        self.assertFalse(parsed['complete']); self.assertFalse(parsed['boundary']); self.assertEqual(parsed['tweets'],[])
        self.assertEqual(parsed['quarantined'],0)
    async def test_hidden_old_snowflake_parent_skips_detail_without_supplying_boundary(self):
        parent_id='2093021694671888665'; child=tweet('2093023742641549624','Thu Aug 27 17:12:01 +0000 2026',in_reply_to_status_id_str=parent_id)
        module=conversation([child]); module['content']['metadata']['conversationMetadata']['allTweetIds']=[parent_id,child['rest_id']]
        parsed=self.c.parse_timeline_page(page([module,cursor()]),'Alice','7','2026-10-03T00:00:00Z','2026-10-04T01:00:00Z')
        self.assertEqual(parsed['quarantined'],0); self.assertFalse(parsed['boundary']); self.assertFalse(parsed['complete'])
        async def fetch(cur): return page([module,cursor('')])
        requests=[]
        async def canonical(identifier): requests.append(identifier); return {'data':{}}
        result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},fetch_detail=canonical)
        self.assertTrue(result['complete']); self.assertEqual(result['accepted'],0); self.assertEqual(requests,[])
    def test_snowflake_exclusion_crosschecks_real_dates_and_rejects_non_snowflakes(self):
        known=[('2106416741035417965','2026-10-03T16:11:01Z'),('2105108121538703453','2026-09-30T01:31:01Z'),('2093023742641549624','2026-08-27T17:12:01Z')]
        for identifier,date in known:
            self.assertEqual(int(self.c.snowflake_timestamp(identifier)),int(self.c.instant(date)))
        lower=self.c.instant('2026-10-03T00:00:00Z'); upper=self.c.instant('2026-10-04T01:00:00Z')
        for identifier in ('100','0','0103021694671888665','9223372036854775808','9999999999999999999999999','not-an-id','2106416741035417965'):
            self.assertFalse(self.c.snowflake_outside_window(identifier,lower,upper),identifier)
        for when in (lower-60,lower,upper,upper+60):
            identifier=str((int(when*1000)-1288834974657)<<22)
            self.assertFalse(self.c.snowflake_outside_window(identifier,lower,upper),identifier)
        self.assertTrue(self.c.snowflake_outside_window('2093021694671888665',lower,upper))
    async def test_missing_small_or_window_parent_cannot_be_excluded_using_child_age(self):
        for parent_id in ('100','2106416741035417965'):
            module=conversation([tweet('2093023742641549624','Thu Aug 27 17:12:01 +0000 2026')]); module['content']['metadata']['conversationMetadata']['allTweetIds'].insert(0,parent_id)
            async def fetch(cur): return page([module,cursor('')])
            requests=[]
            async def canonical(identifier): requests.append(identifier); return {'data':{}}
            result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},fetch_detail=canonical)
            self.assertFalse(result['complete']); self.assertEqual(requests,[parent_id])
    async def test_hidden_edit_id_after_upper_still_requires_original_creation_confirmation(self):
        identifier='2106550367155126272'
        edited=tweet(identifier); edited['edit_control']={'edit_tweet_ids':['2106534768538419200',identifier]}
        module=conversation([]); module['content']['metadata']['conversationMetadata']['allTweetIds']=[identifier]
        parsed=self.c.parse_timeline_page(page([module,cursor('')]),'Alice','7','2026-10-03T00:00:00Z','2026-10-04T01:00:00Z')
        self.assertFalse(parsed['complete']); self.assertEqual(parsed['resolutions'][0]['identifiers'],[identifier])
        async def fetch(cur): return page([module,cursor('')])
        requests=[]
        async def canonical(requested): requests.append(requested); return detail(edited)
        result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},fetch_detail=canonical)
        self.assertTrue(result['complete']); self.assertEqual(requests,[identifier]); self.assertEqual(result['accepted'],1)
        self.assertEqual(result['tweets'][0]['feedItem']['createdAt'],'2026-10-04T00:00:00Z')
    async def test_canonical_subscriber_exclusion_records_ids_without_preview_feed(self):
        bodies=[page([subscriber_item(tweet()),cursor('p1')]),page([subscriber_item(tweet()),item(tweet('80','Thu Oct 01 00:00:00 +0000 2026')),cursor('p2')])]
        async def fetch(cur): return bodies.pop(0)
        requests=[]; emitted=[]
        async def canonical(identifier): requests.append(identifier); return subscriber_detail(tweet())
        result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},on_tweet=emitted.append,fetch_detail=canonical)
        self.assertTrue(result['complete']); self.assertEqual(result['quarantined'],0)
        self.assertEqual(result['subscriberContentExcluded'],1); self.assertEqual(result['subscriberExcludedTweetIds'],['100'])
        self.assertEqual(result['accepted'],0); self.assertEqual(emitted,[]); self.assertEqual(requests,['100'])
    async def test_subscriber_exclusion_never_supplies_coverage_boundary(self):
        requests=[]; pages=[]
        async def fetch(cur): pages.append(cur); return page([subscriber_item(tweet()),cursor('p'+str(len(pages)))])
        async def canonical(identifier): requests.append(identifier); return subscriber_detail(tweet())
        result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},fetch_detail=canonical)
        self.assertFalse(result['complete']); self.assertEqual(result['reason'],'page_limit_reached')
        self.assertEqual(result['subscriberContentExcluded'],1); self.assertEqual(requests,['100'])
    async def test_subscriber_proof_requires_requested_focal_exact_cta_and_official_author_url(self):
        for change in ('no_cta','title','foreign_host','wrong_author_path','http','credentials','missing_date','wrong_id','nested_quote'):
            with self.subTest(change=change):
                body=subscriber_detail(tweet()); entry=body['data']['threaded_conversation_with_injections_v2']['instructions'][0]['entries'][0]
                raw=entry['content']['itemContent']['tweet_results']['result']
                if change=='no_cta': raw.pop('cta')
                elif change=='title': raw['cta']['title']='Show more'
                elif change=='foreign_host': raw['cta']['url']['url']='https://example.com/Alice/superfollows/subscribe'
                elif change=='wrong_author_path': raw['cta']['url']['url']='https://x.com/Other/superfollows/subscribe'
                elif change=='http': raw['cta']['url']['url']='http://x.com/Alice/superfollows/subscribe'
                elif change=='credentials': raw['cta']['url']['url']='https://person@x.com/Alice/superfollows/subscribe'
                elif change=='missing_date': raw['tweet'].pop('created_at')
                elif change=='wrong_id': raw['tweet']['rest_id']='101'
                else:
                    root=tweet('99'); root['quoted_status_result']={'result':raw}; body=detail(root)
                async def fetch(cur): return page([subscriber_item(tweet()),cursor('')])
                async def canonical(identifier): return body
                result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},fetch_detail=canonical)
                self.assertFalse(result['complete']); self.assertEqual(result['tweets'],[])
    async def test_cycle_subscriber_exclusions_deduplicate_main_and_reply(self):
        account={'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        async def resolve(value): return value
        async def fetch(value,kind,cur): return page([subscriber_item(tweet()),cursor('')])
        async def canonical(value,identifier): return subscriber_detail(tweet())
        completed=[]
        await self.c.scan_cycle([account],resolve,fetch,on_complete=completed.append,fetch_detail=canonical)
        self.assertEqual(completed[0]['subscriberContentExcluded'],1); self.assertEqual(completed[0]['subscriberExcludedTweetIds'],['100'])
        self.assertTrue(completed[0]['complete']); self.assertTrue(completed[0]['replyCoverageComplete'])
    async def test_nested_canonical_quote_cannot_confirm_requested_focal(self):
        root=tweet('99'); root['quoted_status_result']={'result':tweet('100')}
        async def fetch(cur): return page([conversation([tweet('100')]),cursor('')])
        async def canonical(identifier): return detail(root)
        result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5,fetch_detail=canonical)
        self.assertFalse(result['complete']); self.assertEqual(result['tweets'],[])
    async def test_deleted_parent_in_conversation_module_resolves_via_canonical_tombstone(self):
        reply=tweet('100',in_reply_to_status_id_str='90',in_reply_to_screen_name='Alice')
        for style,text in (('timeline','This Post was deleted by the Post author. Learn more'),('tweet','This Tweet was deleted by the Tweet author.')):
            with self.subTest(style=style):
                module=conversation([reply]); module['content']['metadata']['conversationMetadata']['allTweetIds']=['90','100']
                async def fetch(cur): return page([module,cursor('')])
                requests=[]
                async def canonical(identifier):
                    requests.append(identifier)
                    return tombstone_detail('90',text,style) if identifier=='90' else detail(reply)
                result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5,fetch_detail=canonical)
                self.assertTrue(result['complete']); self.assertEqual(result['quarantined'],0); self.assertIsNone(result['reason'])
                self.assertEqual(result['subscriberContentExcluded'],0); self.assertEqual(requests,['90','100'])
                self.assertEqual([event['feedItem']['id'] for event in result['tweets']],['100'])
    async def test_unrecognized_deleted_parent_stays_quarantined_and_records_tombstone_text(self):
        reply=tweet('100',in_reply_to_status_id_str='90',in_reply_to_screen_name='Alice')
        module=conversation([reply]); module['content']['metadata']['conversationMetadata']['allTweetIds']=['90','100']
        async def fetch(cur): return page([module,cursor('')])
        async def canonical(identifier):
            return tombstone_detail('90','此帖已被作者删除。了解更多','timeline') if identifier=='90' else detail(reply)
        with tempfile.TemporaryDirectory() as directory:
            gate=self.c.RequestGate(Path(directory)/'cooldown.json')
            previous=self.c.DIAGNOSTIC_SINK; self.c.DIAGNOSTIC_SINK=gate.record_structure
            try: result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5,fetch_detail=canonical)
            finally: self.c.DIAGNOSTIC_SINK=previous
            self.assertFalse(result['complete']); self.assertEqual(result['reason'],'unknown_conversation_module')
            records=[json.loads(line) for line in (Path(directory)/'owned-reader-pause-diagnostics.jsonl').read_text(encoding='utf-8').splitlines()]
            unresolved=[record for record in records if record['kind']=='canonical_unresolved']
            self.assertEqual(len(unresolved),1)
            self.assertEqual(unresolved[0]['error'],'canonical_focal_unconfirmed')
            self.assertTrue(unresolved[0]['exactEntry'])
            self.assertEqual(unresolved[0]['itemType'],'TimelineTombstone')
            self.assertEqual(unresolved[0]['tombstoneText'],'此帖已被作者删除。了解更多')
            self.assertNotIn('body 100',json.dumps(records,ensure_ascii=False))
    async def test_empty_detail_counts_as_deleted_only_with_recorded_delete_for_that_id(self):
        # Mirrors @kovainvest 2026-11-28: self-reply kept, parent deleted; TweetDetail returns the
        # exact parent entry with an empty result and no tombstone.
        reply=tweet('100',in_reply_to_status_id_str='90',in_reply_to_screen_name='Alice')
        module=conversation([reply]); module['content']['metadata']['conversationMetadata']['allTweetIds']=['90','100']
        empty_parent={'data':{'threaded_conversation_with_injections_v2':{'instructions':[{'type':'TimelineAddEntries','entries':[
            {'entryId':'tweet-90','content':{'entryType':'TimelineTimelineItem','itemContent':{'itemType':'TimelineTweet','tweetDisplayType':'Tweet','tweet_results':{}}}},
            item(reply)]}]}}}
        async def fetch(cur): return page([module,cursor('')])
        def account(**extra): return {'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z',**extra}
        async def scan(acct,parent_body=empty_parent):
            async def canonical(identifier): return parent_body if identifier=='90' else detail(reply)
            with tempfile.TemporaryDirectory() as directory:
                gate=self.c.RequestGate(Path(directory)/'cooldown.json')
                previous=self.c.DIAGNOSTIC_SINK; self.c.DIAGNOSTIC_SINK=gate.record_structure
                try: result=await self.c.scan_account(fetch,acct,5,fetch_detail=canonical)
                finally: self.c.DIAGNOSTIC_SINK=previous
                path=Path(directory)/'owned-reader-pause-diagnostics.jsonl'
                kinds=[json.loads(line)['kind'] for line in path.read_text(encoding='utf-8').splitlines()] if path.exists() else []
            return result,kinds
        result,kinds=await scan(account())
        self.assertFalse(result['complete']); self.assertEqual(result['reason'],'unknown_conversation_module')
        self.assertIn('canonical_unresolved',kinds)
        result,kinds=await scan(account(deletedTweetIds=['55']))
        self.assertFalse(result['complete'],'evidence for another tweet must not count')
        result,kinds=await scan(account(deletedTweetIds=['90']))
        self.assertTrue(result['complete']); self.assertEqual(result['quarantined'],0); self.assertIsNone(result['reason'])
        self.assertEqual([event['feedItem']['id'] for event in result['tweets']],['100'])
        self.assertIn('deleted_by_recorded_evidence',kinds); self.assertNotIn('canonical_unresolved',kinds)
        parent=tweet('90')
        result,kinds=await scan(account(deletedTweetIds=['90']),detail(parent))
        self.assertTrue(result['complete'])
        self.assertNotIn('deleted_by_recorded_evidence',kinds,'evidence never overrides a tweet X actually returns')
    async def test_inline_deleted_tombstone_in_conversation_skips_parent_detail_without_boundary(self):
        reply=tweet('100',in_reply_to_status_id_str='90',in_reply_to_screen_name='Alice')
        for style in ('timeline','tweet'):
            with self.subTest(style=style):
                module=conversation([reply]); module['content']['metadata']['conversationMetadata']['allTweetIds']=['90','100']
                deleted_content=tombstone_item('90',style=style)['content']['itemContent']
                module['content']['items'].insert(0,{'entryId':'profile-conversation-999-tweet-90','item':{'itemContent':deleted_content}})
                parsed=self.c.parse_timeline_page(page([module,cursor()]),'Alice','7','2026-10-03T00:00:00Z','2026-10-04T01:00:00Z')
                self.assertFalse(parsed['boundary']); self.assertEqual(parsed['resolutions'][0]['identifiers'],['100'])
                async def fetch(cur): return page([module,cursor('')])
                requests=[]
                async def canonical(identifier): requests.append(identifier); return detail(reply)
                result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5,fetch_detail=canonical)
                self.assertTrue(result['complete']); self.assertEqual(requests,['100']); self.assertEqual(result['accepted'],1)
    async def test_non_deleted_tombstones_and_unavailable_nodes_remain_quarantined(self):
        reply=tweet('100',in_reply_to_status_id_str='90',in_reply_to_screen_name='Alice')
        cases=[
            ('protected', tombstone_detail('90',"You’re unable to view this Post because this account owner limits who can view their Posts.",'timeline')),
            ('generic_unavailable', tombstone_detail('90','This Post is unavailable.','tweet')),
            ('wrong_entry_id', tombstone_detail('99','This Post was deleted by the Post author. Learn more','timeline')),
            ('tweet_unavailable', {'data':{'threaded_conversation_with_injections_v2':{'instructions':[{'type':'TimelineAddEntries','entries':[{'entryId':'tweet-90','content':{'entryType':'TimelineTimelineItem','itemContent':{'itemType':'TimelineTweet','tweet_results':{'result':{'__typename':'TweetUnavailable','reason':'Protected'}}}}}]}]}}}),
            ('empty_results', {'data':{'threaded_conversation_with_injections_v2':{'instructions':[{'type':'TimelineAddEntries','entries':[{'entryId':'tweet-90','content':{'entryType':'TimelineTimelineItem','itemContent':{'itemType':'TimelineTweet','tweet_results':{}}}}]}]}}}),
        ]
        for name,body in cases:
            with self.subTest(case=name):
                module=conversation([reply]); module['content']['metadata']['conversationMetadata']['allTweetIds']=['90','100']
                async def fetch(cur): return page([module,cursor('')])
                async def canonical(identifier): return body if identifier=='90' else detail(reply)
                result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5,fetch_detail=canonical)
                self.assertFalse(result['complete']); self.assertEqual(result['reason'],'unknown_conversation_module')
                self.assertEqual([event['feedItem']['id'] for event in result['tweets']],['100'])
    def test_standalone_deleted_tombstone_is_skipped_without_boundary(self):
        parsed=self.c.parse_timeline_page(page([tombstone_item('90'),cursor()]),'Alice','7','2026-10-03T00:00:00Z','2026-10-04T01:00:00Z')
        self.assertEqual(parsed['quarantined'],0); self.assertFalse(parsed['boundary']); self.assertFalse(parsed['complete']); self.assertEqual(parsed['tweets'],[])
    async def test_canonical_request_pause_retains_incomplete_scan(self):
        async def fetch(cur): return page([conversation([tweet('100')]),cursor('')])
        async def canonical(identifier): raise self.c.ReaderStop('request_budget_reached')
        with self.assertRaises(self.c.ReaderStop) as caught:
            await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5,fetch_detail=canonical)
        self.assertFalse(caught.exception.account_result['complete'])
        self.assertEqual(caught.exception.account_result['pages'],1)
    async def test_canonical_pause_keeps_already_verified_standalone_items(self):
        async def fetch(cur): return page([item(tweet('101')),conversation([tweet('100')]),cursor('')])
        async def canonical(identifier): raise self.c.ReaderStop('request_budget_reached')
        emitted=[]
        with self.assertRaises(self.c.ReaderStop) as caught:
            await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},5,on_tweet=emitted.append,fetch_detail=canonical)
        self.assertEqual([event['feedItem']['id'] for event in emitted],['101'])
        self.assertEqual(caught.exception.account_result['accepted'],1)
    async def test_global_cycle_checks_all_seven_main_windows_before_first_reply(self):
        accounts=[{'username':'Alice'+str(index),'userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'} for index in range(7)]
        operations=[]; completed=[]
        async def resolve(account): return account
        async def fetch(account,kind,cur):
            operations.append((kind,account['username']))
            return page([item(tweet(str(100+len(operations)),username=account['username'])),cursor('')])
        await self.c.scan_cycle(accounts,resolve,fetch,max_pages=5,on_complete=completed.append)
        self.assertEqual(operations[:7],[('posts','Alice'+str(index)) for index in range(7)])
        self.assertEqual(operations[7],('replies','Alice0'))
        self.assertEqual(len(completed),7); self.assertTrue(all(result['complete'] for result in completed))
        self.assertTrue(all(result['pages']==2 for result in completed))
    async def test_reply_budget_pause_emits_all_completed_main_accounts_once(self):
        accounts=[{'username':'Alice'+str(index),'userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'} for index in range(7)]
        operations=[]; completed=[]; tweets=[]
        async def resolve(account): return account
        async def fetch(account,kind,cur):
            operations.append((kind,account['username']))
            if kind=='replies': raise self.c.ReaderStop('request_budget_reached','2026-10-04T02:00:00Z')
            return page([item(tweet(str(100+len(operations)),username=account['username'])),cursor('')])
        with self.assertRaises(self.c.ReaderStop):
            await self.c.scan_cycle(accounts,resolve,fetch,max_pages=5,on_tweet=tweets.append,on_complete=completed.append)
        self.assertEqual(operations[:7],[('posts','Alice'+str(index)) for index in range(7)])
        self.assertEqual(len(completed),7); self.assertEqual(len(tweets),7)
        self.assertEqual(len({result['username'] for result in completed}),7)
        self.assertTrue(all(result['complete'] and not result['replyCoverageComplete'] for result in completed))
        self.assertTrue(all(result['replyReason']=='request_budget_reached' for result in completed))
    async def test_audit_windows_follow_owned_posts_and_never_scan_replies(self):
        window={'userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        accounts=[{'username':'Audit',**window,'purpose':'audit'},{'username':'Owned',**window}]
        operations=[]; completed=[]
        async def resolve(account): return account
        async def fetch(account,kind,cur):
            operations.append((kind,account['username']))
            return page([item(tweet(str(100+len(operations)),username=account['username'])),cursor('')])
        await self.c.scan_cycle(accounts,resolve,fetch,on_complete=completed.append)
        self.assertEqual(operations,[('posts','Owned'),('posts','Audit'),('replies','Owned')])
        audit=next(result for result in completed if result['username']=='Audit')
        self.assertTrue(audit['complete']); self.assertEqual(audit['purpose'],'audit')
        self.assertEqual(audit['pages'],1); self.assertFalse(audit['replyCoverageComplete'])

    async def test_failover_runs_after_owned_replies_and_never_reads_replies(self):
        window={'userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        accounts=[{'username':'Backup',**window,'purpose':'failover'},{'username':'Owned',**window}]
        operations=[]; completed=[]
        async def resolve(account): return account
        async def fetch(account,kind,cur):
            operations.append((account['username'],kind))
            return page([cursor('')])
        await self.c.scan_cycle(accounts,resolve,fetch,on_complete=completed.append)
        self.assertEqual(operations,[('Owned','posts'),('Owned','replies'),('Backup','posts')])
        backup=next(r for r in completed if r['username']=='Backup')
        self.assertTrue(backup['complete']); self.assertFalse(backup['replyCoverageComplete'])
    async def test_cover_runs_after_owned_replies_failover_and_retries_posts_only_two_pages(self):
        # PM #98: another collector's authors only use what is left; posts only, at most 2 pages each.
        window={'userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        accounts=[{'username':'Cover',**window,'purpose':'cover'},{'username':'Backup',**window,'purpose':'failover'},
                  {'username':'Again',**window,'purpose':'retry'},{'username':'Owned',**window}]
        operations=[]; completed=[]
        async def resolve(account): return account
        async def fetch(account,kind,cur):
            operations.append((account['username'],kind))
            return page([item(tweet(str(100+len(operations)),username=account['username'])),cursor('more'+str(len(operations)))]) if account['username']=='Cover' else page([cursor('')])
        await self.c.scan_cycle(accounts,resolve,fetch,max_pages=5,on_complete=completed.append)
        self.assertEqual(operations[:2],[('Owned','posts'),('Owned','replies')])
        self.assertEqual(operations.index(('Backup','posts')),2)
        self.assertEqual(operations[-2:],[('Cover','posts'),('Cover','posts')])
        self.assertLess(max(i for i,op in enumerate(operations) if op[0]=='Again'),len(operations)-2)
        cover=next(r for r in completed if r['username']=='Cover')
        self.assertEqual(cover['purpose'],'cover'); self.assertEqual(cover['pages'],2); self.assertFalse(cover['complete'])
        self.assertFalse(cover['replyCoverageComplete'])
    async def test_cover_budget_stop_propagates_after_owned_complete_without_counting_cover_as_required(self):
        window={'userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        accounts=[{'username':'Owned',**window},{'username':'Cover',**window,'purpose':'cover'}]
        completed=[]
        async def resolve(account): return account
        async def fetch(account,kind,cur):
            if account['username']=='Cover': raise self.c.ReaderStop('request_budget_reached')
            return page([cursor('')])
        with self.assertRaises(self.c.ReaderStop) as stopped:
            await self.c.scan_cycle(accounts,resolve,fetch,on_complete=completed.append)
        self.assertEqual(stopped.exception.reason,'request_budget_reached')
        self.assertEqual([r['username'] for r in completed if r['complete']],['Owned'])
        required=self.c.required_owned(accounts)
        self.assertEqual(required,{'owned'})
        self.assertFalse(self.c.budget_stop_is_pause(1,required,'request_budget_reached'))
        self.assertTrue(self.c.budget_stop_is_pause(0,required,'request_budget_reached'))
        self.assertTrue(self.c.budget_stop_is_pause(1,required,'rate_limited'))
    async def test_audit_gets_a_turn_before_busy_owned_windows_exhaust_budget(self):
        window={'userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        accounts=[{'username':name,**window} for name in ('First','Busy')]
        accounts.append({'username':'Audit',**window,'purpose':'audit'})
        operations=[]; completed=[]
        async def resolve(account): return account
        async def fetch(account,kind,cur):
            operations.append(account['username'])
            if account['username']=='Busy': raise self.c.ReaderStop('request_budget_reached')
            return page([cursor('')])
        with self.assertRaises(self.c.ReaderStop):
            await self.c.scan_cycle(accounts,resolve,fetch,on_complete=completed.append)
        self.assertEqual(operations,['First','Audit','Busy'])
        self.assertTrue(next(result for result in completed if result['username']=='Audit')['complete'])
    async def test_missing_inline_focal_can_be_confirmed_by_its_exact_detail(self):
        focal=tweet('100')
        module=conversation([tweet('90')],focal='100')
        async def fetch(cur): return page([module,cursor('')])
        requested=[]
        async def canonical(identifier):
            requested.append(identifier); return detail(focal)
        result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},fetch_detail=canonical)
        self.assertTrue(result['complete']); self.assertEqual(requested,['100'])
        self.assertEqual([event['feedItem']['id'] for event in result['tweets']],['100'])
    async def test_foreign_detail_cannot_confirm_a_missing_inline_focal(self):
        module=conversation([tweet('90')],focal='100')
        async def fetch(cur): return page([module,cursor('')])
        async def canonical(identifier): return detail(tweet('100',username='Other',user_id='8'))
        result=await self.c.scan_account(fetch,{'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'},fetch_detail=canonical)
        self.assertFalse(result['complete']); self.assertEqual(result['tweets'],[])
    async def test_audit_unknown_structure_remains_incomplete_without_reply_request(self):
        account={'username':'Alice','userId':'7','purpose':'audit','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        operations=[]; completed=[]; emitted=[]
        async def resolve(value): return value
        async def fetch(value,kind,cur): operations.append(kind); return {'data':{}}
        await self.c.scan_cycle([account],resolve,fetch,on_tweet=emitted.append,on_complete=completed.append)
        self.assertEqual(operations,['posts']); self.assertEqual(emitted,[])
        self.assertFalse(completed[0]['complete'])
        self.assertEqual(completed[0]['reason'],'timeline_structure_unrecognized')
    async def test_cached_author_protected_root_keeps_audit_incomplete(self):
        account={'username':'Alice','userId':'7','purpose':'audit','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        for privacy_field in ('privacy','legacy'):
            with self.subTest(privacy_field=privacy_field):
                root=tweet(); root['core']['user_results']['result'][privacy_field]={'protected':True}
                operations=[]; emitted=[]; completed=[]
                async def resolve(value): return value
                async def fetch(value,kind,cur): operations.append(kind); return page([item(root),cursor('')])
                await self.c.scan_cycle([account],resolve,fetch,on_tweet=emitted.append,on_complete=completed.append)
                self.assertEqual(operations,['posts'])
                self.assertEqual(emitted,[])
                self.assertFalse(completed[0]['complete'])
                self.assertEqual(completed[0]['reason'],'protected_account')
    async def test_audit_reuses_canonical_identity_and_original_window_checks(self):
        account={'username':'Alice','userId':'7','purpose':'audit','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        parent=tweet('90','Thu Oct 01 00:00:00 +0000 2026'); root=tweet('100')
        root['quoted_status_result']={'result':tweet('99',username='Other',user_id='8')}
        requests=[]; emitted=[]; completed=[]
        async def resolve(value): return value
        async def fetch(value,kind,cur):
            self.assertEqual(kind,'posts')
            return page([conversation([parent,root]),cursor('')])
        async def canonical(value,identifier): requests.append(identifier); return detail(root)
        await self.c.scan_cycle([account],resolve,fetch,on_tweet=emitted.append,on_complete=completed.append,fetch_detail=canonical)
        self.assertEqual(requests,['100']); self.assertTrue(completed[0]['complete'])
        self.assertEqual([event['feedItem']['id'] for event in emitted],['100'])
        self.assertEqual(emitted[0]['feedItem']['createdAt'],'2026-10-04T00:00:00Z')
        self.assertEqual(emitted[0]['feedItem']['quotedTweet']['id'],'99')

# PM #102 (@kawzinvests): two inputs with different final unconfirmed entries that the older records cannot tell apart.
WINDOW={'username':'Alice','userId':'7','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
GROUP_ENUM_STRINGS={'posts','replies','other','missing','owned','audit','failover','retry','cover','focal','standalone',
    'unparsed_entry','unknown_conversation_module','timeline_structure_unrecognized','author_mismatch','protected_account',
    'incomplete_content','invalid_date','invalid_media','canonical_focal_unconfirmed','canonical_structure_unrecognized',
    'TimelineTimelineItem','TimelineTimelineModule','TimelineTimelineCursor','TimelineTweet','TimelineTombstone','TimelineUser',
    'Tweet','TweetWithVisibilityResults','TweetTombstone','TweetUnavailable','TweetPreviewDisplay','untyped',
    'VerticalConversation','Vertical','VerticalGrid','Carousel','list','object','null','not_object','parent_not_object',
    'not_applicable','not_requested','completed','interrupted',
    'profile_mismatch','instruction_invalid','instruction_entries_invalid','instruction_unknown','entry_not_object',
    'content_not_object','cursor_invalid','entry_type_unknown','module_unfocused','module_unrecognized','module_focal_missing',
    'module_focal_multiple','standalone_result_unusable','standalone_entry_id_unmatched','focal_result_unusable','feed_invalid',
    'feed_author_mismatch','feed_in_window','feed_outside_window','feed_other_author','no_feed','excluded_deleted',
    'excluded_recorded_delete','excluded_subscriber','excluded_empty_result','unconfirmed'}

def empty_detail(identifier, extra):
    return {'data':{'threaded_conversation_with_injections_v2':{'instructions':[{'type':'TimelineAddEntries','entries':[
        {'entryId':'tweet-'+identifier,'content':{'entryType':'TimelineTimelineItem','itemContent':{'itemType':'TimelineTweet','tweetDisplayType':'Tweet','tweet_results':{}}}},
        item(extra)]}]}}}

def kawz_inputs():
    reply=tweet('100',in_reply_to_status_id_str='90',in_reply_to_screen_name='Alice')
    module=conversation([reply]); module['content']['metadata']['conversationMetadata']['allTweetIds']=['90','100']
    timeline=page([module,subscriber_item(tweet('110')),cursor('')])
    # A: the module's missing candidate stays unconfirmed; the standalone preview is confirmed subscriber content.
    module_fails={'90':empty_detail('90',reply),'100':detail(reply),'110':subscriber_detail(tweet('110'))}
    # B: the module's missing candidate is confirmed subscriber content; the standalone entry stays unconfirmed.
    standalone_fails={'90':subscriber_detail(tweet('90')),'100':detail(reply),'110':empty_detail('110',reply)}
    return timeline,module_fails,standalone_fails

class GroupDiagnostics(unittest.IsolatedAsyncioTestCase):
    def setUp(self): self.c=load_core()
    async def run_scan(self,timeline,details,sink=True,coverage=False,account=None,timelines=None):
        requests=[]; account=account or WINDOW
        async def fetch(*args):
            requests.append(('page',)+tuple(args)); return deepcopy(timelines.pop(0) if timelines else timeline)
        async def canonical(identifier): requests.append(('detail',identifier)); return deepcopy(details[identifier])
        with tempfile.TemporaryDirectory() as directory:
            gate=self.c.RequestGate(Path(directory)/'cooldown.json')
            previous=self.c.DIAGNOSTIC_SINK; self.c.DIAGNOSTIC_SINK=gate.record_structure if sink is True else sink
            try:
                if coverage: result=await self.c.scan_coverage(fetch,account,5,fetch_detail=canonical)
                else: result=await self.c.scan_account(fetch,account,5,fetch_detail=canonical,timeline='posts')
            finally: self.c.DIAGNOSTIC_SINK=previous
            path=Path(directory)/'owned-reader-pause-diagnostics.jsonl'
            text=path.read_text(encoding='utf-8') if path.exists() else ''
        result.pop('checkedAt',None)
        return result,requests,[json.loads(line) for line in text.splitlines()],text
    def groups(self,records): return [record for record in records if record['kind']=='unconfirmed_group']
    def old(self,records):
        return [{key:value for key,value in record.items() if key!='at'} for record in records if record['kind']!='unconfirmed_group']
    def assert_sanitized(self,records,text):
        for secret in ('Alice','alice','"90"','"100"','"110"','body','subscriber','x.com','Subscribe','tweet-','profile-conversation','pbs.twimg','http'):
            self.assertNotIn(secret,json.dumps(self.groups(records),ensure_ascii=False))
        allowed=set(self.c.RequestGate.GROUP_DIAGNOSTIC_KEYS)|{'at','kind'}
        def walk(value):
            if isinstance(value,dict):
                for key,child in value.items():
                    self.assertIsInstance(key,str); walk(child)
            elif isinstance(value,list):
                for child in value: walk(child)
            elif isinstance(value,str): self.assertIn(value,GROUP_ENUM_STRINGS)
            elif isinstance(value,bool) or value is None: pass
            else: self.assertIsInstance(value,int); self.assertLessEqual(value,100)
        for record in self.groups(records):
            self.assertLessEqual(set(record),allowed)
            walk({key:value for key,value in record.items() if key not in ('at','kind')})
            self.assertNotIn('username',record); self.assertNotIn('tombstoneText',record)

    async def test_kawzinvests_inputs_are_identical_in_old_records_but_distinct_in_group_records(self):
        timeline,module_fails,standalone_fails=kawz_inputs()
        a,requests_a,records_a,text_a=await self.run_scan(timeline,module_fails)
        b,requests_b,records_b,text_b=await self.run_scan(timeline,standalone_fails)
        for result in (a,b):
            self.assertFalse(result['complete']); self.assertEqual(result['reason'],'unparsed_entry')
            self.assertEqual((result['quarantined'],result['accepted'],result['subscriberContentExcluded']),(1,1,1))
        self.assertEqual(self.old(records_a),self.old(records_b),'the pre-PM #102 records cannot tell the two apart')
        group_a,group_b=self.groups(records_a),self.groups(records_b)
        self.assertEqual(len(group_a),1); self.assertEqual(len(group_b),1)
        self.assertNotEqual(group_a[0],group_b[0])
        self.assertEqual(group_a[0]['source'],'module_unfocused'); self.assertEqual(group_a[0]['entryType'],'TimelineTimelineModule')
        self.assertEqual((group_a[0]['candidateCount'],group_a[0]['inlineCount'],group_a[0]['inlineCandidates'],group_a[0]['hasFocal']),(2,1,1,False))
        self.assertEqual(group_a[0]['outcomes'],{'feed_in_window':1,'unconfirmed':1})
        self.assertEqual(group_b[0]['source'],'standalone_result_unusable'); self.assertEqual(group_b[0]['entryType'],'TimelineTimelineItem')
        self.assertEqual((group_b[0]['itemType'],group_b[0]['resultType'],group_b[0]['innerType']),('TimelineTweet','TweetPreviewDisplay','untyped'))
        self.assertEqual(group_b[0]['outcomes'],{'unconfirmed':1})
        for record in (group_a[0],group_b[0]):
            self.assertEqual(record['pageReason'],'unparsed_entry'); self.assertEqual(record['pageConfirmedGroups'],1)
            self.assertEqual((record['timeline'],record['purpose'],record['page'],record['detailPath'],record['count']),('posts','owned',1,'completed',1))
            self.assertEqual(record['failures'],[{'error':'canonical_focal_unconfirmed','exactEntry':True,'entryCount':2,'hasTombstone':False,
                'recordedDelete':False,'itemType':'TimelineTweet','tweetResults':'object','resultShape':'missing','count':1}])
            # The username-bearing records written for this page sit right before the group record.
            self.assertEqual(record['precedingRecords'],2)
        self.assertEqual([r['kind'] for r in records_a],['conversation_module_quarantined','canonical_unresolved','unconfirmed_group'])
        self.assert_sanitized(records_a,text_a); self.assert_sanitized(records_b,text_b)
        self.assertEqual(requests_a,requests_b)

    async def test_diagnostics_change_neither_results_nor_requests(self):
        timeline,module_fails,standalone_fails=kawz_inputs()
        def broken_sink(kind,detail): raise OSError('disk full')
        for details in (module_fails,standalone_fails):
            for coverage in (False,True):
                with self.subTest(coverage=coverage):
                    plain=await self.run_scan(timeline,details,sink=None,coverage=coverage)
                    traced=await self.run_scan(timeline,details,coverage=coverage)
                    broken=await self.run_scan(timeline,details,sink=broken_sink,coverage=coverage)
                    self.assertEqual(plain[2],[]); self.assertTrue(self.groups(traced[2]))
                    self.assertEqual(plain[0],traced[0]); self.assertEqual(plain[1],traced[1])
                    self.assertEqual(plain[0],broken[0]); self.assertEqual(plain[1],broken[1])

    async def test_reply_scan_reuses_cache_and_says_so(self):
        timeline,module_fails,_=kawz_inputs()
        result,requests,records,text=await self.run_scan(timeline,module_fails,coverage=True)
        self.assertEqual([r for r in requests if r[0]=='detail'],[('detail','90'),('detail','100'),('detail','110')])
        posts,replies=[record for record in self.groups(records)]
        self.assertEqual((posts['timeline'],posts['lookups'],posts['cacheHits']),('posts',2,0))
        self.assertEqual((replies['timeline'],replies['lookups'],replies['cacheHits'],replies['failures']),('replies',0,2,[]))
        self.assertEqual(replies['outcomes'],{'feed_in_window':1,'unconfirmed':1}); self.assertEqual(replies['precedingRecords'],1)
        self.assert_sanitized(records,text)

    async def test_tombstone_wording_cursor_values_and_feed_errors_never_reach_group_records(self):
        reply=tweet('100',in_reply_to_status_id_str='90',in_reply_to_screen_name='Alice')
        module=conversation([reply]); module['content']['metadata']['conversationMetadata']['allTweetIds']=['90','100']
        bad=tweet('120'); bad['legacy']['truncated']=True
        timeline=page([module,item(bad),cursor('secret-cursor-value')])
        details={'90':tombstone_detail('90','此帖已被作者删除。了解更多','timeline'),'100':detail(reply)}
        result,requests,records,text=await self.run_scan(timeline,details,timelines=[timeline,page([cursor('')])])
        self.assertFalse(result['complete'])
        self.assertIn('此帖已被作者删除',json.dumps(self.old(records),ensure_ascii=False),'the older canonical_unresolved record keeps its tombstone text unchanged')
        groups=self.groups(records)
        dumped=json.dumps(groups,ensure_ascii=False)
        for secret in ('此帖','secret-cursor','"120"'): self.assertNotIn(secret,dumped)
        module_record=next(record for record in groups if record['source']=='module_unfocused')
        self.assertTrue(module_record['failures'][0]['hasTombstone']); self.assertEqual(module_record['failures'][0]['itemType'],'TimelineTombstone')
        feed_record=next(record for record in groups if record['source']=='feed_invalid')
        self.assertEqual((feed_record['feedError'],feed_record['selection'],feed_record['detailPath'],feed_record['resultType']),('incomplete_content','standalone','not_applicable','Tweet'))
        self.assert_sanitized(records,text)

    async def test_same_shapes_merge_and_each_page_is_capped(self):
        modules=[]
        for index in range(12):
            content={'entryType':'TimelineTimelineModule','displayType':'Carousel' if index<4 else 'VerticalConversation',
                     'metadata':{'conversationMetadata':{}},'items':[{'entryId':'x','item':{'itemContent':{'itemType':'TimelineTweet'}}}]*(index if index>=4 else 1)}
            modules.append({'entryId':'profile-conversation-'+str(index),'content':content})
        timeline=page([*modules,cursor('')])
        result,requests,records,text=await self.run_scan(timeline,{})
        groups=self.groups(records)
        self.assertEqual(len(groups),self.c.GROUP_RECORDS_PER_PAGE)
        self.assertEqual(groups[0]['count'],4); self.assertEqual(groups[0]['displayType'],'Carousel'); self.assertEqual(groups[0]['firstEntryIndex'],0)
        self.assertEqual((groups[0]['pageGroups'],groups[0]['pageShapes'],groups[0]['pageQuarantined'],groups[0]['unattributed']),(12,9,12,0))
        self.assertEqual([record['pageRecordIndex'] for record in groups],list(range(6)))
        self.assertEqual(result['quarantined'],12)
        self.assert_sanitized(records,text)

    async def test_detail_pause_writes_interrupted_records_and_keeps_the_stop(self):
        timeline,module_fails,_=kawz_inputs()
        calls=[]
        async def fetch(cursor): return deepcopy(timeline)
        async def canonical(identifier):
            calls.append(identifier)
            if len(calls)==2: raise self.c.ReaderStop('request_budget_reached')
            return deepcopy(module_fails[identifier])
        with tempfile.TemporaryDirectory() as directory:
            gate=self.c.RequestGate(Path(directory)/'cooldown.json')
            previous=self.c.DIAGNOSTIC_SINK; self.c.DIAGNOSTIC_SINK=gate.record_structure
            try:
                with self.assertRaises(self.c.ReaderStop) as stopped:
                    await self.c.scan_account(fetch,WINDOW,5,fetch_detail=canonical,timeline='posts')
            finally: self.c.DIAGNOSTIC_SINK=previous
            records=[json.loads(line) for line in (Path(directory)/'owned-reader-pause-diagnostics.jsonl').read_text(encoding='utf-8').splitlines()]
        self.assertEqual(stopped.exception.reason,'request_budget_reached'); self.assertEqual(stopped.exception.account_result['quarantined'],2)
        groups=self.groups(records)
        self.assertEqual([(record['source'],record['detailPath'],record['interrupted']) for record in groups],
                         [('module_unfocused','interrupted',True),('standalone_result_unusable','interrupted',True)])

# PM #102 empty-result skip. Synthetic, sanitized stand-in for @kawzinvests: a VerticalConversation module without a
# focal tweet names candidates 90 and 100 but only carries 100; TweetDetail for 90 has the exact entry with an empty
# tweet_results object (no result, no tombstone, no recorded DELETE).
def skip_reply(username='Alice', user_id='7', identifier='100', parent='90'):
    return tweet(identifier,username=username,user_id=user_id,in_reply_to_status_id_str=parent,in_reply_to_screen_name=username)

def skip_module(missing=('90',), username='Alice', user_id='7', entry='profile-conversation-999', extra_items=()):
    reply=skip_reply(username,user_id)
    module=conversation([*extra_items,reply]); module['entryId']=entry
    module['content']['metadata']['conversationMetadata']['allTweetIds']=[*missing,*[r['rest_id'] for r in extra_items],'100']
    return module

def skip_timeline(*entries):
    return page([*(entries or (skip_module(),)),cursor('')])

def exact_empty_detail(identifier, username='Alice', user_id='7'):
    return empty_detail(identifier,skip_reply(username,user_id))

def detail_with(identifier, item_content, extra=None):
    entries=[{'entryId':'tweet-'+identifier,'content':{'entryType':'TimelineTimelineItem','itemContent':item_content}}]
    if extra is not None: entries.append(item(extra))
    return {'data':{'threaded_conversation_with_injections_v2':{'instructions':[{'type':'TimelineAddEntries','entries':entries}]}}}

class EmptyResultSkip(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.c=load_core(); self.temp=tempfile.TemporaryDirectory(); self.directory=Path(self.temp.name)
        self.path=self.directory/self.c.EMPTY_SKIP_FILE
        self.gate=self.c.RequestGate(self.directory/'cooldown.json')
        self.previous_sink=self.c.DIAGNOSTIC_SINK; self.c.DIAGNOSTIC_SINK=self.gate.record_structure
    def tearDown(self):
        self.c.DIAGNOSTIC_SINK=self.previous_sink; self.temp.cleanup()
    def accounts(self,*names):
        return [{**WINDOW,'username':name,'userId':str(7+index)} for index,name in enumerate(names or ('Alice',))]
    async def round(self,timelines=None,details=None,accounts=None,stop_at=None,store=True):
        """One bridge round: a fresh store read from disk (as each bridge process does), scan_cycle, close."""
        accounts=accounts or self.accounts(); timelines=timelines or {}; details=details or {}
        skips=self.c.EmptyResultSkips.load(self.path) if store else None
        requests=[]; tweets=[]; completed=[]; stopped=None
        async def resolve(account): return account
        async def fetch(account,kind,cursor):
            requests.append(('page',account['username'],kind))
            body=timelines.get((account['username'],kind),timelines.get(account['username'],skip_timeline()))
            return deepcopy(body(cursor) if callable(body) else body)
        async def canonical(account,identifier):
            requests.append(('detail',account['username'],identifier))
            if stop_at==identifier: raise self.c.ReaderStop('rate_limited','2026-10-04T02:00:00Z')
            body=details.get((account['username'],identifier),details.get(identifier))
            if body is None: body=exact_empty_detail(identifier) if identifier!='100' else detail(skip_reply(account['username'],account['userId']))
            return deepcopy(body)
        try: await self.c.scan_cycle(accounts,resolve,fetch,5,tweets.append,completed.append,canonical,empty_skips=skips)
        except self.c.ReaderStop as error: stopped=error.reason
        return {'completed':{result['username']:result for result in completed},'requests':requests,'stopped':stopped,
                'tweets':[event['feedItem']['id'] for event in tweets],'details':[r[2] for r in requests if r[0]=='detail']}
    def records(self):
        if not self.path.exists(): return {}
        return {record['tweetId']:record for record in json.loads(self.path.read_text(encoding='utf-8'))['records']}
    def diagnostics(self):
        path=self.directory/'owned-reader-pause-diagnostics.jsonl'
        return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()] if path.exists() else []
    def assert_incomplete(self,result,username='Alice'):
        account=result['completed'][username]
        self.assertFalse(account['complete']); self.assertEqual(account['reason'],'unknown_conversation_module')

    async def test_rounds_one_to_three_stay_incomplete_and_round_four_passes_over_the_post(self):
        for number in (1,2,3):
            result=await self.round()
            self.assert_incomplete(result)
            self.assertFalse(result['completed']['Alice']['replyCoverageComplete'])
            self.assertEqual(result['details'],['90','100'],'replies reuse the posts lookup')
            self.assertIn('100',result['tweets'])
            self.assertEqual(self.records()['90']['count'],number)
        record=self.records()['90']
        self.assertEqual((record['status'],record['username'],record['reason'],record['skippedRounds']),('skipped','Alice','detail_result_missing',0))
        self.assertEqual(record['skippedAt'],record['lastSeenAt']); self.assertLessEqual(record['firstSeenAt'],record['lastSeenAt'])
        self.assertEqual(self.path.stat().st_mode & 0o777,0o600)
        self.assertNotIn('body',self.path.read_text(encoding='utf-8'),'no text is stored')
        fourth=await self.round()
        alice=fourth['completed']['Alice']
        self.assertTrue(alice['complete']); self.assertIsNone(alice['reason']); self.assertEqual(alice['quarantined'],0)
        self.assertTrue(alice['replyCoverageComplete']); self.assertEqual(alice['replyQuarantined'],0)
        self.assertEqual(fourth['details'],['100'],'a skipped post spends no TweetDetail request')
        self.assertEqual(fourth['tweets'],['100'],'the rest of the group is still verified and ingested; nothing is emitted for 90')
        self.assertEqual(self.records()['90']['skippedRounds'],1)
        self.assertEqual(self.records()['90']['count'],3)
        marked=[r for r in self.diagnostics() if r['kind']=='empty_result_skip']
        self.assertTrue(any(r.get('marked')==1 for r in marked))
        for record in marked:
            self.assertNotIn('90',json.dumps(record)); self.assertNotIn('Alice',json.dumps(record)); self.assertNotIn('username',record)

    async def test_repeats_within_one_round_count_once(self):
        timeline=skip_timeline(skip_module(),skip_module(entry='profile-conversation-998'))
        for number in (1,2):
            result=await self.round({'Alice':timeline})
            self.assertEqual(result['details'],['90','100'])
            self.assertEqual(self.records()['90']['count'],number,'posts, replies and two modules are one round')

    async def test_counts_survive_a_new_process_and_only_the_file_carries_them(self):
        await self.round(); await self.round()
        reloaded=self.c.EmptyResultSkips.load(self.path)
        self.assertTrue(reloaded.usable); self.assertEqual(reloaded.records[('90','alice')]['count'],2)
        self.assertFalse(reloaded.skipped_for('90','Alice'))
        await self.round()
        self.assertTrue(self.c.EmptyResultSkips.load(self.path).skipped_for('90','alice'))
        self.assertFalse(self.c.EmptyResultSkips.load(self.path).skipped_for('90','Bob'))
        self.assertFalse((self.directory/'cooldown.json').exists(),'the cooldown file is untouched')
        self.assertEqual([p.name for p in self.directory.iterdir() if p.name.endswith('.tmp')],[])

    async def test_round_without_a_lookup_adds_nothing(self):
        await self.round()
        # Stopped before 90 was requested (403, rate limit, budget, timeout all stop the round the same way).
        stopped=await self.round(stop_at='90')
        self.assertEqual(stopped['stopped'],'rate_limited'); self.assertEqual(self.records()['90']['count'],1)
        # Stopped after 90 was seen in the shape: the round was not seen whole, so it is not counted either.
        stopped=await self.round(stop_at='100')
        self.assertEqual(stopped['details'],['90','100']); self.assertEqual(self.records()['90']['count'],1)
        # A complete round in which the post is not in the window at all.
        quiet=await self.round({'Alice':page([item(tweet('200')),cursor('')])})
        self.assertTrue(quiet['completed']['Alice']['complete']); self.assertEqual(self.records()['90']['count'],1)
        await self.round(); self.assertEqual(self.records()['90']['count'],2)
        third=await self.round(); self.assert_incomplete(third)
        self.assertEqual(self.records()['90']['status'],'skipped')
        self.assertTrue((await self.round())['completed']['Alice']['complete'])

    async def test_a_round_with_another_shape_or_normal_content_starts_over(self):
        await self.round(); await self.round()
        other=await self.round(details={'90':tombstone_detail('90','This Post is unavailable.')})
        self.assert_incomplete(other); self.assertEqual(self.records(),{})
        await self.round(); await self.round(); self.assertEqual(self.records()['90']['count'],2)
        normal=await self.round(details={'90':detail(tweet('90'))})
        self.assertTrue(normal['completed']['Alice']['complete']); self.assertIn('90',normal['tweets'])
        self.assertEqual(self.records(),{})
        again=await self.round(); self.assert_incomplete(again); self.assertEqual(self.records()['90']['count'],1)

    def test_only_the_exact_detail_shape_matches(self):
        def content(**changes):
            value={'itemType':'TimelineTweet','tweetDisplayType':'Tweet','tweet_results':{}}; value.update(changes)
            return {key:item for key,item in value.items() if item is not ...}
        exact=detail_with('90',content(),skip_reply())
        self.assertTrue(self.c.empty_result_shape(exact,'90',ValueError('canonical_focal_unconfirmed')))
        twice=deepcopy(exact); entries=twice['data']['threaded_conversation_with_injections_v2']['instructions'][0]['entries']; entries.append(deepcopy(entries[0]))
        module_entry=deepcopy(exact); module_entry['data']['threaded_conversation_with_injections_v2']['instructions'][0]['entries'][0]['content']['entryType']='TimelineTimelineModule'
        variants={
            'entry_missing':detail(skip_reply()),
            'tweet_results_missing':detail_with('90',content(tweet_results=...)),
            'tweet_results_null':detail_with('90',content(tweet_results=None)),
            'tweet_results_list':detail_with('90',content(tweet_results=[])),
            'result_null':detail_with('90',content(tweet_results={'result':None})),
            'result_unavailable':detail_with('90',content(tweet_results={'result':{'__typename':'TweetUnavailable'}})),
            'result_unknown':detail_with('90',content(tweet_results={'result':{'__typename':'Mystery'}})),
            'result_untyped':detail_with('90',content(tweet_results={'result':{}})),
            'tombstone':detail_with('90',content(tombstoneInfo={'text':'This Post is unavailable.'})),
            'other_item_type':detail_with('90',content(itemType='TimelineTombstone')),
            'item_content_missing':detail_with('90',None),
            'two_exact_entries':twice,'module_entry':module_entry,
            'no_instructions':{'data':{'threaded_conversation_with_injections_v2':{}}},
        }
        for name,body in variants.items():
            with self.subTest(name=name):
                self.assertFalse(self.c.empty_result_shape(body,'90',ValueError('canonical_focal_unconfirmed')))
        self.assertFalse(self.c.empty_result_shape(exact,'90',ValueError('canonical_structure_unrecognized')))
        self.assertFalse(self.c.empty_result_shape(exact,'91',ValueError('canonical_focal_unconfirmed')))

    async def test_similar_but_different_shapes_never_pass(self):
        unknown=detail_with('90',{'itemType':'TimelineTweet','tweet_results':{'result':{'__typename':'Mystery'}}},skip_reply())
        missing=detail_with('90',{'itemType':'TimelineTweet'},skip_reply())
        # A focal module whose focal tweet has no item: the group requires the author.
        focal_missing=conversation([skip_reply()],focal='90'); focal_missing['content']['metadata']['conversationMetadata']['allTweetIds']=['90','100']
        # A module with a focal ID but no item list still takes the unfocused path; it is not the kawzinvests shape.
        focal_no_items=conversation([skip_reply()],focal='90'); focal_no_items['content']['metadata']['conversationMetadata']['allTweetIds']=['90','100']
        focal_no_items['content']['items']=[]
        empty_inline={'entryId':'profile-conversation-999-tweet-90','item':{'itemContent':{'itemType':'TimelineTweet','tweet_results':{}}}}
        inline_module=skip_module(); inline_module['content']['items'].insert(0,empty_inline)
        standalone={'entryId':'tweet-90','content':{'entryType':'TimelineTimelineItem','itemContent':{'itemType':'TimelineTweet','tweet_results':{}}}}
        cases={
            'unknown_result':({},{'90':unknown}),
            'tweet_results_missing':({},{'90':missing}),
            'focal_missing_module':({'Alice':skip_timeline(focal_missing)},{}),
            'focal_without_items':({'Alice':skip_timeline(focal_no_items)},{}),
            'candidate_has_an_empty_item':({'Alice':skip_timeline(inline_module)},{}),
            'standalone_entry':({'Alice':skip_timeline(standalone)},{}),
        }
        for name,(timelines,details) in cases.items():
            with self.subTest(name=name):
                self.path.unlink(missing_ok=True)
                for _ in range(4):
                    result=await self.round(timelines,details)
                    self.assertFalse(result['completed']['Alice']['complete'])
                    self.assertIn('90',result['details'])
                self.assertEqual(self.records(),{})

    async def test_recorded_delete_keeps_its_own_rule_and_is_not_a_skip(self):
        accounts=[{**WINDOW,'deletedTweetIds':['90']}]
        result=await self.round(accounts=accounts)
        self.assertTrue(result['completed']['Alice']['complete']); self.assertEqual(self.records(),{})

    async def test_several_posts_or_authors_at_once_never_pass(self):
        many=skip_timeline(skip_module(missing=('90','91','92')))
        for _ in range(4):
            result=await self.round({'Alice':many})
            self.assertFalse(result['completed']['Alice']['complete']); self.assertEqual(result['details'],['90','91','92','100'])
        self.assertEqual(self.records(),{})
        accounts=self.accounts('Alice','Bob')
        timelines={'Bob':skip_timeline(skip_module(username='Bob',user_id='8'))}
        details={('Bob','90'):exact_empty_detail('90','Bob','8')}
        for _ in range(4):
            result=await self.round(timelines,details,accounts)
            for name in ('Alice','Bob'): self.assert_incomplete(result,name)
        self.assertEqual(self.records(),{})
        guard=[r for r in self.diagnostics() if r['kind']=='empty_result_skip' and r.get('guard')]
        self.assertTrue(guard); self.assertEqual((guard[-1]['posts'],guard[-1]['authors']),(1,2))

    async def test_two_posts_of_one_author_may_pass_and_a_crowded_round_does_not_count(self):
        pair=skip_timeline(skip_module(missing=('90','91')))
        for _ in range(3): self.assertFalse((await self.round({'Alice':pair}))['completed']['Alice']['complete'])
        fourth=await self.round({'Alice':pair})
        self.assertTrue(fourth['completed']['Alice']['complete']); self.assertEqual(fourth['details'],['100'])
        self.path.unlink()
        accounts=self.accounts('Alice','Bob'); quiet={'Bob':page([item(tweet('300',username='Bob',user_id='8')),cursor('')])}
        crowded={'Bob':skip_timeline(skip_module(username='Bob',user_id='8'))}
        details={('Bob','90'):exact_empty_detail('90','Bob','8')}
        await self.round(quiet,details,accounts); await self.round(quiet,details,accounts)
        await self.round(crowded,details,accounts)
        self.assertEqual(self.records()['90']['count'],2,'a round with two authors in the shape is not counted')
        await self.round(quiet,details,accounts); self.assertEqual(self.records()['90']['status'],'skipped')
        self.assertTrue((await self.round(quiet,details,accounts))['completed']['Alice']['complete'])

    async def test_other_posts_of_the_group_and_page_are_still_ingested_and_checked(self):
        for _ in range(3): await self.round()
        broken=tweet('210'); broken['legacy']['truncated']=True
        timeline=skip_timeline(item(tweet('200')),skip_module(),item(broken))
        result=await self.round({'Alice':timeline})
        self.assertEqual(result['details'],['100'])
        self.assertEqual(sorted(result['tweets']),['100','200'])
        alice=result['completed']['Alice']
        self.assertFalse(alice['complete']); self.assertEqual(alice['reason'],'unparsed_entry'); self.assertEqual(alice['quarantined'],1)

    async def test_skip_applies_to_owned_authors_only(self):
        for _ in range(3): await self.round()
        for purpose in ('retry','cover','failover','audit'):
            with self.subTest(purpose=purpose):
                result=await self.round(accounts=[{**WINDOW,'purpose':purpose}])
                self.assertFalse(result['completed']['Alice']['complete']); self.assertIn('90',result['details'])
        self.assertEqual(self.records()['90']['status'],'skipped')

    async def test_content_back_in_the_timeline_is_ingested_and_ends_the_skip(self):
        for _ in range(3): await self.round()
        standalone=await self.round({'Alice':skip_timeline(item(tweet('90')),skip_module())})
        self.assertIn('90',standalone['tweets']); self.assertNotIn('90',standalone['details'])
        self.assertEqual(self.records(),{})
        again=await self.round(); self.assert_incomplete(again); self.assertIn('90',again['details'])
        self.assertEqual(self.records()['90']['count'],1)
        self.path.unlink()
        for _ in range(3): await self.round()
        inline=await self.round({'Alice':skip_timeline(skip_module(missing=(),extra_items=(tweet('90'),)))},{'90':detail(tweet('90'))})
        self.assertTrue(inline['completed']['Alice']['complete']); self.assertIn('90',inline['tweets']); self.assertIn('90',inline['details'])
        self.assertEqual(self.records(),{})

    async def test_missing_damaged_or_unwritable_store_changes_nothing(self):
        def same(result):
            return {name:{key:value for key,value in account.items() if key!='checkedAt'} for name,account in result['completed'].items()}
        plain=await self.round(store=False)
        for _ in range(3): await self.round()
        good=self.path.read_text(encoding='utf-8')
        damaged={'truncated':good[:-5],'bad_record':good.replace('"count":3','"count":1'),
                 'extra_key':good.replace('"count":3','"count":3,"text":"x"'),'too_large':good+' '*self.c.EMPTY_SKIP_MAX_BYTES}
        for name,text in damaged.items():
            with self.subTest(name=name):
                self.path.write_text(text,encoding='utf-8')
                result=await self.round()
                self.assert_incomplete(result); self.assertEqual(result['details'],['90','100'])
                self.assertEqual(self.path.read_text(encoding='utf-8'),text,'an unusable file is left as it is')
        self.assertTrue(any(r.get('event')=='store_unreadable' for r in self.diagnostics()))
        self.assertTrue(any(r.get('event')=='store_too_large' for r in self.diagnostics()))
        self.path.unlink(); self.path.mkdir()
        self.assertEqual(same(await self.round()),same(plain))
        self.path.rmdir(); blocker=self.directory/'blocked'; blocker.write_text('',encoding='utf-8')
        self.path=blocker/self.c.EMPTY_SKIP_FILE
        unwritable=await self.round()
        self.assertEqual(same(unwritable),same(plain)); self.assertEqual(unwritable['requests'],plain['requests'])
        self.assertTrue(any(r.get('event')=='store_update_failed' for r in self.diagnostics()))

    def preload(self,records):
        self.path.write_text(json.dumps({'version':1,'records':records}),encoding='utf-8')
    def stored(self,identifier,status='skipped',seen=None,username='Carol'):
        seen=seen or self.c.iso_now()
        return {'tweetId':identifier,'username':username,'firstSeenAt':seen,'lastSeenAt':seen,'count':3 if status=='skipped' else 1,
                'status':status,'reason':'detail_result_missing','skippedAt':seen if status=='skipped' else None,'skippedRounds':0}

    async def test_full_store_never_drops_a_skip_silently(self):
        old='2026-01-01T00:00:00.000Z'
        self.preload([self.stored(str(1000+index),seen=self.c.iso_now()) for index in range(self.c.EMPTY_SKIP_MAX_RECORDS)])
        await self.round()
        records=self.records(); self.assertNotIn('90',records); self.assertEqual(len(records),self.c.EMPTY_SKIP_MAX_RECORDS)
        self.assertTrue(all(record['status']=='skipped' for record in records.values()))
        self.assertTrue(any(r.get('dropped')==1 for r in self.diagnostics()))
        recent=self.c.iso_now()
        self.preload([*[self.stored(str(1000+index),seen=recent) for index in range(self.c.EMPTY_SKIP_MAX_RECORDS-2)],
                      self.stored('3000','counting',seen=recent),self.stored('3001','counting',seen=self.c.iso_now())])
        await self.round()
        records=self.records(); self.assertIn('90',records); self.assertNotIn('3000',records); self.assertIn('3001',records)
        self.assertEqual(sum(record['status']=='skipped' for record in records.values()),self.c.EMPTY_SKIP_MAX_RECORDS-2)
        self.assertTrue(any(r.get('evicted')==1 for r in self.diagnostics()))
        self.preload([self.stored('4000',seen=old),self.stored('4001')])
        await self.round({'Alice':page([cursor('')])})
        self.assertEqual(set(self.records()),{'4001'},'a skip unseen for a week is removed, and says so')
        self.assertTrue(any(r.get('expired')==1 for r in self.diagnostics()))

    async def test_bridge_process_reads_and_writes_the_file_next_to_the_cooldown_file(self):
        try: import twscrape
        except ImportError: self.skipTest('requires pinned twscrape Linux venv')
        from unittest.mock import patch
        from types import SimpleNamespace
        bridge=load_bridge(); cooldown=self.directory/'cooldown.json'
        task={'version':1,'runId':'fixture','sessionDbPath':str(self.directory/'offline-unused.db'),'cooldownFilePath':str(cooldown),
              'maxRequests':80,'deadlineMs':180000,'minIntervalMs':2000,'maxPages':5,'accounts':[dict(WINDOW)]}
        async def one_round():
            calls=[]; events=[]
            class FixtureAPI:
                def __init__(self,*args,**kwargs): pass
                async def _gql_item(self,operation,variables): calls.append('page'); return SimpleNamespace(json=lambda:deepcopy(skip_timeline()))
                async def tweet_details_raw(self,identifier,kv=None):
                    calls.append(str(identifier)); body=exact_empty_detail('90') if identifier==90 else detail(skip_reply())
                    return SimpleNamespace(json=lambda:deepcopy(body))
            def emit(kind,**fields): events.append({'type':kind,**fields})
            with patch.object(bridge,'session_status',lambda _: {'sessionAvailable':True,'until':None}),patch.object(bridge,'sdk_version',lambda:'0.20.1'),patch.object(twscrape,'API',FixtureAPI):
                await bridge.run(task,emit)
            return calls,[e for e in events if e['type']=='account_complete'][0],events
        for number in (1,2,3):
            calls,complete,events=await one_round()
            self.assertFalse(complete['complete']); self.assertIn('90',calls)
            self.assertFalse(any(e['type']=='paused' for e in events))
        self.assertEqual(self.records()['90']['status'],'skipped')
        calls,complete,events=await one_round()
        self.assertTrue(complete['complete']); self.assertNotIn('90',calls)
        self.assertEqual(events[-1]['type'],'cycle_complete')
        self.assertFalse(cooldown.exists())
        self.assertEqual(self.path.stat().st_mode & 0o777,0o600)

    # ---- Review round 1 regressions ----
    def skipped_alice(self,*extra):
        self.preload([self.stored('90',username='Alice'),*extra])
    def unusable_standalone(self,identifier='90'):
        return {'entryId':'tweet-'+identifier,'content':{'entryType':'TimelineTimelineItem','itemContent':{'itemType':'TimelineTweet','tweet_results':{}}}}
    def inline_empty_module(self):
        module=skip_module(entry='profile-conversation-997')
        module['content']['items'].insert(0,{'entryId':'profile-conversation-997-tweet-90','item':{'itemContent':{'itemType':'TimelineTweet','tweet_results':{}}}})
        return module
    async def test_a_skip_never_stands_in_for_a_detail_check_elsewhere_in_the_round(self):
        # R1 must-fix 1: the skip may not reach the shared detail cache. A group that cannot be skipped still asks
        # TweetDetail; content that is back is ingested and ends the record. Both orders, same page, two pages,
        # and posts versus replies.
        def pages(first,second):
            return lambda value:page([first,cursor('p2')]) if value is None else page([second,cursor('')])
        for kind in ('standalone','inline_empty'):
            other=self.unusable_standalone() if kind=='standalone' else self.inline_empty_module()
            arrangements={
                'same_page_skip_first':{'Alice':skip_timeline(skip_module(),other)},
                'same_page_other_first':{'Alice':skip_timeline(other,skip_module())},
                'two_pages_skip_first':{'Alice':pages(skip_module(),other)},
                'two_pages_other_first':{'Alice':pages(other,skip_module())},
                'posts_skip_replies_other':{('Alice','posts'):skip_timeline(),('Alice','replies'):skip_timeline(other)},
                'posts_other_replies_skip':{('Alice','posts'):skip_timeline(other),('Alice','replies'):skip_timeline()},
            }
            for name,timelines in arrangements.items():
                with self.subTest(kind=kind,arrangement=name):
                    self.skipped_alice()
                    result=await self.round(timelines,{'90':detail(tweet('90'))})
                    alice=result['completed']['Alice']
                    self.assertIn('90',result['details'],'the group that cannot be skipped asks TweetDetail')
                    self.assertIn('90',result['tweets'],'content that is back is ingested')
                    self.assertTrue(alice['complete']); self.assertTrue(alice['replyCoverageComplete'])
                    self.assertEqual(self.records(),{},'normal content ends the skip')
        # Still in the shape: the group that cannot be skipped stays unconfirmed and the record ends (another context).
        self.skipped_alice()
        result=await self.round({'Alice':skip_timeline(skip_module(),self.unusable_standalone())})
        self.assertIn('90',result['details']); self.assertFalse(result['completed']['Alice']['complete'])
        self.assertEqual(self.records(),{})
        # Several skippable groups in one round still spend no request.
        self.skipped_alice()
        result=await self.round({'Alice':skip_timeline(skip_module(),skip_module(entry='profile-conversation-998'))})
        self.assertEqual(result['details'],['100']); self.assertTrue(result['completed']['Alice']['complete'])

    async def test_records_are_kept_per_author(self):
        # R1 must-fix 2: one post ID in two authors' conversations is two records.
        accounts=self.accounts('Alice','Bob')
        bob={'Bob':skip_timeline(skip_module(username='Bob',user_id='8'))}
        bob_empty={('Bob','90'):exact_empty_detail('90','Bob','8')}
        self.skipped_alice()
        for number in (1,2,3):
            result=await self.round(bob,bob_empty,accounts)
            self.assertTrue(result['completed']['Alice']['complete'],'Alice keeps her skip')
            self.assertNotIn(('detail','Alice','90'),result['requests'])
            self.assert_incomplete(result,'Bob')
            records=self.records_by_author()
            self.assertEqual(records[('90','alice')]['status'],'skipped')
            self.assertEqual(records[('90','bob')]['count'],number)
        self.assertEqual(self.records_by_author()[('90','bob')]['status'],'skipped')
        result=await self.round(bob,bob_empty,accounts)
        self.assertTrue(result['completed']['Bob']['complete']); self.assertNotIn('90',result['details'])
        # Bob's post comes back: only Bob's record ends.
        result=await self.round(bob,{('Bob','90'):detail(tweet('90',username='Bob',user_id='8'))},accounts)
        self.assertNotIn(('detail','Bob','90'),result['requests'],'Bob is still skipped, so nothing is looked up for him')
        self.assertEqual(set(self.records_by_author()),{('90','alice'),('90','bob')})
        self.preload([self.stored('90',username='Alice'),{**self.stored('90','counting',username='Bob'),'count':2}])
        bob_inline={'Bob':skip_timeline(skip_module(missing=(),username='Bob',user_id='8',extra_items=(tweet('90',username='Bob',user_id='8'),)))}
        result=await self.round(bob_inline,{('Bob','90'):detail(tweet('90',username='Bob',user_id='8'))},accounts)
        self.assertTrue(result['completed']['Bob']['complete']); self.assertTrue(result['completed']['Alice']['complete'])
        self.assertEqual(set(self.records_by_author()),{('90','alice')})
        # A full store of skips never loses one to another author's new count.
        full=[self.stored('90',username='Alice'),*[self.stored(str(1000+index)) for index in range(self.c.EMPTY_SKIP_MAX_RECORDS-1)]]
        self.preload(full)
        await self.round(bob,bob_empty,accounts)
        records=self.records_by_author()
        self.assertIn(('90','alice'),records); self.assertNotIn(('90','bob'),records); self.assertEqual(len(records),self.c.EMPTY_SKIP_MAX_RECORDS)
        # The file may hold one post for two authors, but never the same author twice.
        self.preload([self.stored('90',username='Alice'),self.stored('90',username='Bob')])
        self.assertTrue(self.c.EmptyResultSkips.load(self.path).usable)
        self.preload([self.stored('90',username='Alice'),self.stored('90',username='ALICE')])
        self.assertFalse(self.c.EmptyResultSkips.load(self.path).usable)
    def records_by_author(self):
        if not self.path.exists(): return {}
        return {(record['tweetId'],record['username'].lower()):record for record in json.loads(self.path.read_text(encoding='utf-8'))['records']}

    def test_detail_instructions_follow_canonical_tweet(self):
        # R1 must-fix 3A: canonical_tweet reads only TimelineAddEntries and TimelineReplaceEntry.
        entry=empty_detail('90',skip_reply())['data']['threaded_conversation_with_injections_v2']['instructions'][0]['entries'][0]
        for kind in ('TimelinePinEntry','TimelineSomethingNew',None):
            with self.subTest(kind=kind):
                body={'data':{'threaded_conversation_with_injections_v2':{'instructions':[{'type':kind,'entry':deepcopy(entry)}]}}}
                with self.assertRaises(ValueError): self.c.canonical_tweet(body,'90')
                self.assertFalse(self.c.empty_result_shape(body,'90',ValueError('canonical_focal_unconfirmed')))
        replace={'data':{'threaded_conversation_with_injections_v2':{'instructions':[{'type':'TimelineReplaceEntry','entry':deepcopy(entry)}]}}}
        self.assertTrue(self.c.empty_result_shape(replace,'90',ValueError('canonical_focal_unconfirmed')))

    async def test_module_without_an_item_list_or_with_unwrappable_items_is_not_the_shape(self):
        # R1 must-fix 3B: no items (missing, empty, not a list) means nothing is known to be missing; an inline item
        # that fails to unwrap is still "in the module".
        def without_items(value):
            module=skip_module(); module['content'].pop('items')
            if value is not ...: module['content']['items']=value
            return module
        bad_inner=tweet('90'); bad_inner.pop('legacy'); bad_inner.pop('__typename')
        wrapped=skip_module()
        wrapped['content']['items'].insert(0,{'entryId':'x','item':{'itemContent':{'itemType':'TimelineTweet','tweet_results':{'result':{'__typename':'TweetWithVisibilityResults','tweet':bad_inner}}}}})
        cases={'items_missing':without_items(...),'items_empty':without_items([]),'items_object':without_items({'0':{}}),'wrapper_fails_to_unwrap':wrapped}
        for name,module in cases.items():
            with self.subTest(name=name):
                parsed=self.c.parse_timeline_page(skip_timeline(module),'Alice','7',WINDOW['fromAt'],WINDOW['throughAt'])
                self.assertEqual([group['notInline'] for group in parsed['resolutions']],[[]])
                self.path.unlink(missing_ok=True)
                for _ in range(4):
                    result=await self.round({'Alice':skip_timeline(module)})
                    self.assertFalse(result['completed']['Alice']['complete']); self.assertIn('90',result['details'])
                self.assertEqual(self.records(),{})
        parsed=self.c.parse_timeline_page(skip_timeline(),'Alice','7',WINDOW['fromAt'],WINDOW['throughAt'])
        self.assertEqual(parsed['resolutions'][0]['notInline'],['90'],'the kawzinvests module itself still qualifies')

    def test_typename_conflicts_and_renamed_result_keys_are_not_the_shape(self):
        # R1 suggestion 2.
        def body(**item_content):
            return detail_with('90',{'itemType':'TimelineTweet','tweet_results':{},**item_content},skip_reply())
        self.assertTrue(self.c.empty_result_shape(body(__typename='TimelineTweet'),'90',ValueError('canonical_focal_unconfirmed')))
        self.assertTrue(self.c.empty_result_shape(body(tweet_results={'__typename':'TweetResults'}),'90',ValueError('canonical_focal_unconfirmed')))
        for name,changes in {'typename_conflict':{'__typename':'TimelineTombstone'},'renamed_result':{'tweet_results':{'tweet':{}}},
                             'extra_key':{'tweet_results':{'__typename':'TweetResults','legacy':{}}}}.items():
            with self.subTest(name=name):
                self.assertFalse(self.c.empty_result_shape(body(**changes),'90',ValueError('canonical_focal_unconfirmed')))

    async def test_store_version_and_top_level_keys_are_strict(self):
        # R1 suggestion 3: JSON true equals 1 in Python; extra top-level keys are not this file.
        record=self.stored('90',username='Alice')
        for name,data in {'version_true':{'version':True,'records':[record]},'version_float':{'version':1.0,'records':[record]},
                          'extra_key':{'version':1,'records':[record],'note':'x'}}.items():
            with self.subTest(name=name):
                self.path.write_text(json.dumps(data),encoding='utf-8')
                self.assertFalse(self.c.EmptyResultSkips.load(self.path).usable)
        self.path.write_text(json.dumps({'version':1,'records':[record]}),encoding='utf-8')
        self.assertTrue(self.c.EmptyResultSkips.load(self.path).usable)

    def test_save_closes_the_descriptor_when_fchmod_fails(self):
        from unittest.mock import patch
        store=self.c.EmptyResultSkips.load(self.path); store.records={}
        closed=[]; real_close=os.close
        def failing_fchmod(*args): raise OSError('fchmod failed')
        def tracking_close(descriptor): closed.append(descriptor); return real_close(descriptor)
        with patch.object(self.c.os,'fchmod',failing_fchmod),patch.object(self.c.os,'close',tracking_close):
            with self.assertRaises(OSError): store.save()
        self.assertEqual(len(closed),1)
        self.assertEqual([p.name for p in self.directory.iterdir() if p.name.endswith('.tmp')],[])
        self.assertFalse(self.path.exists())

class Protocol(unittest.TestCase):
    def setUp(self): self.c = load_core()
    def test_deleted_evidence_must_be_unique_bounded_identifiers(self):
        base={'version':1,'runId':'r','sessionDbPath':'/s','cooldownFilePath':'/c','maxRequests':10,'deadlineMs':1000,'minIntervalMs':2000,'maxPages':1}
        def task(deleted): return {**base,'accounts':[{'username':'alice','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T00:00:00Z','deletedTweetIds':deleted}]}
        self.c.validate_task(task(['90','91']))
        for bad in ('90',[90],['x'],['90','90'],[str(1000+i) for i in range(201)]):
            with self.subTest(bad=str(bad)[:20]):
                with self.assertRaises(ValueError): self.c.validate_task(task(bad))

    def test_invalid_task_bounds_rejected(self):
        valid = {'version':1,'runId':'r','sessionDbPath':'/private/db','cooldownFilePath':'/private/cooldown','maxRequests':80,'deadlineMs':180000,'minIntervalMs':2000,'maxPages':5,'accounts':[{'username':'Alice','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}]}
        self.c.validate_task(valid)
        for name, value in [('maxRequests',81),('deadlineMs',180001),('minIntervalMs',1999),('maxPages',6),('version',2)]:
            bad=deepcopy(valid); bad[name]=value
            with self.subTest(name=name), self.assertRaises(ValueError): self.c.validate_task(bad)
    def test_missing_session_protocol_never_echoes_input_secret(self):
        task={'version':1,'runId':'r','mode':'doctor','sessionDbPath':'/does-not-exist/secret-cookie','cooldownFilePath':'/does-not-exist/cooldown'}
        result=subprocess.run([sys.executable,str(ROOT/'x-owned-reader-bridge.py')], input=json.dumps(task),text=True,capture_output=True)
        events=[json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual(events[-1]['type'], 'cycle_complete')
        self.assertNotIn('secret-cookie', result.stdout+result.stderr)
        self.assertEqual(result.returncode,0)
    def test_up_to_one_hundred_task_accounts_with_optional_audit_role(self):
        accounts=[{'username':'Author'+str(index),'fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z',**({'purpose':'audit'} if index>=7 else {})} for index in range(100)]
        task={'version':1,'runId':'r','sessionDbPath':'/private/db','cooldownFilePath':'/private/cooldown','maxRequests':80,'deadlineMs':180000,'minIntervalMs':2000,'maxPages':5,'accounts':accounts}
        try: self.c.validate_task(task)
        except ValueError as error: self.fail('One hundred distinct task authors should be accepted: '+str(error))
        for invalid in ([],accounts+[{'username':'Extra','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}],accounts+[accounts[0]]):
            with self.subTest(size=len(invalid)), self.assertRaises(ValueError): self.c.validate_task({**task,'accounts':invalid})
    def test_cover_purpose_is_accepted_and_an_author_twice_is_still_rejected(self):
        window={'fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        task={'version':1,'runId':'r','sessionDbPath':'/private/db','cooldownFilePath':'/private/cooldown','maxRequests':80,'deadlineMs':180000,'minIntervalMs':2000,'maxPages':5,
              'accounts':[{'username':'Alice',**window},{'username':'Bob',**window,'purpose':'cover'}]}
        self.assertEqual(self.c.validate_task(task)['accounts'][1]['purpose'],'cover')
        duplicate={**task,'accounts':[{'username':'Alice',**window},{'username':'Bob',**window,'purpose':'audit'},{'username':'bob',**window,'purpose':'cover'}]}
        with self.assertRaisesRegex(ValueError,'duplicate_account'): self.c.validate_task(duplicate)
    def test_unknown_account_purpose_is_rejected(self):
        account={'username':'Alice','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        task={'version':1,'runId':'r','sessionDbPath':'/private/db','cooldownFilePath':'/private/cooldown','maxRequests':80,'deadlineMs':180000,'minIntervalMs':2000,'maxPages':5,'accounts':[account]}
        for invalid in ('owned','probe','',None,False,{},[]):
            with self.subTest(purpose=invalid), self.assertRaises(ValueError): self.c.validate_task({**task,'accounts':[{**account,'purpose':invalid}]})
    def test_protocol_timestamps_use_bounded_fractional_utc_format(self):
        self.assertRegex(self.c.iso_now(),r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$')
        self.assertRegex(self.c.RequestGate.to_iso(1791072000.123456),r'^2026-10-04T00:00:00\.123Z$')
    def test_doctor_respects_existing_endpoint_lock_without_mutation(self):
        import sqlite3
        bridge=load_bridge()
        with tempfile.TemporaryDirectory() as directory:
            db=Path(directory)/'accounts.db'; future='2099-01-01T00:00:00Z'
            locks=json.dumps({'TweetDetail':future,'OtherEndpoint':future})
            with closing(sqlite3.connect(db)) as connection:
                connection.execute('CREATE TABLE accounts(active INTEGER,locks TEXT)')
                connection.execute('INSERT INTO accounts VALUES(1,?)',(locks,)); connection.commit()
            status=bridge.session_status(db)
            self.assertTrue(status['sessionAvailable']); self.assertGreater(status['until'],time.time())
            with closing(sqlite3.connect(db)) as connection: self.assertEqual(connection.execute('SELECT locks FROM accounts').fetchone()[0],locks)
    def test_malformed_private_cooldown_is_sanitized_and_finishes_protocol(self):
        with tempfile.TemporaryDirectory() as directory:
            cooldown=Path(directory)/'cooldown.json'; cooldown.write_text('["secret-cookie-value"]')
            task={'version':1,'runId':'safe-run','mode':'doctor','sessionDbPath':str(Path(directory)/'missing.db'),'cooldownFilePath':str(cooldown)}
            result=subprocess.run([sys.executable,str(ROOT/'x-owned-reader-bridge.py')],input=json.dumps(task),text=True,capture_output=True)
            self.assertEqual(result.stderr,''); self.assertNotIn('secret-cookie-value',result.stdout)
            events=[json.loads(line) for line in result.stdout.splitlines()]
            self.assertEqual(events[-1]['type'],'cycle_complete')
    @unittest.skipUnless(sys.platform.startswith('linux'), 'Linux flock test')
    def test_busy_session_process_lock_pauses_without_mutating_cooldown_or_doctor(self):
        import fcntl
        import sqlite3
        with tempfile.TemporaryDirectory() as directory:
            db=Path(directory)/'private-session.db'; cooldown=Path(directory)/'cooldown.json'
            with closing(sqlite3.connect(db)) as connection:
                connection.execute('CREATE TABLE accounts(active INTEGER,locks TEXT)')
                connection.execute('INSERT INTO accounts VALUES(1,?)',('{}',)); connection.commit()
            task={'version':1,'runId':'safe-lock-run','sessionDbPath':str(db),'cooldownFilePath':str(cooldown),'maxRequests':80,'deadlineMs':180000,'minIntervalMs':2000,'maxPages':5,'accounts':[{'username':'Alice','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}]}
            with Path(str(db)+'.reader.lock').open('a+') as held:
                fcntl.flock(held,fcntl.LOCK_EX|fcntl.LOCK_NB)
                result=subprocess.run([sys.executable,str(ROOT/'x-owned-reader-bridge.py')],input=json.dumps(task),text=True,capture_output=True,timeout=10)
                events=[json.loads(line) for line in result.stdout.splitlines()]
                pauses=[event for event in events if event['type']=='paused']
                self.assertEqual(len(pauses),1); self.assertEqual(pauses[0]['reason'],'in_progress')
                self.assertGreater(self.c.instant(pauses[0]['nextRetryAt']),time.time())
                self.assertEqual(events[-1]['type'],'cycle_complete'); self.assertEqual(events[-1]['requests'],0)
                self.assertEqual(result.returncode,0); self.assertEqual(result.stderr,''); self.assertFalse(cooldown.exists())
                doctor=subprocess.run([sys.executable,str(ROOT/'x-owned-reader-bridge.py')],input=json.dumps({**task,'mode':'doctor'}),text=True,capture_output=True,timeout=10)
                doctor_events=[json.loads(line) for line in doctor.stdout.splitlines()]
                self.assertEqual(doctor_events[0]['type'],'doctor'); self.assertTrue(doctor_events[0]['sessionAvailable'])
                self.assertFalse(any(event['type']=='paused' for event in doctor_events))
                self.assertFalse(cooldown.exists())
    @unittest.skipUnless(sys.platform.startswith('linux'), 'Linux flock test')
    def test_session_process_lock_is_private_and_released_after_failure(self):
        import fcntl
        with tempfile.TemporaryDirectory() as directory:
            db=Path(directory)/'private-session.db'; cooldown=Path(directory)/'cooldown.json'
            task={'version':1,'runId':'safe-lock-run','sessionDbPath':str(db),'cooldownFilePath':str(cooldown),'maxRequests':80,'deadlineMs':180000,'minIntervalMs':2000,'maxPages':5,'accounts':[{'username':'Alice','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}]}
            result=subprocess.run([sys.executable,str(ROOT/'x-owned-reader-bridge.py')],input=json.dumps(task),text=True,capture_output=True,timeout=10)
            events=[json.loads(line) for line in result.stdout.splitlines()]
            self.assertEqual(next(event for event in events if event['type']=='paused')['reason'],'session_unavailable')
            lock=Path(str(db)+'.reader.lock')
            self.assertTrue(lock.exists()); self.assertEqual(lock.stat().st_mode&0o777,0o600)
            with lock.open('a+') as held: fcntl.flock(held,fcntl.LOCK_EX|fcntl.LOCK_NB)

try:
    import httpx
except ImportError:
    httpx = None

@unittest.skipIf(httpx is None, 'HTTPx transport tests run in pinned Linux SDK venv')
class Transport(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        asyncio.get_running_loop().slow_callback_duration=1
        self.c=load_core(); self.temp=tempfile.TemporaryDirectory(); self.path=Path(self.temp.name)/'cooldown.json'; self.received=[]; self.replies=[]
        async def serve(reader, writer):
            request=await reader.readuntil(b'\r\n\r\n'); self.received.append((time.monotonic(),request.decode().splitlines()[0]))
            status, headers, body = self.replies.pop(0)
            wire=f'HTTP/1.1 {status} Response\r\nConnection: close\r\nContent-Length: {len(body)}\r\n'+''.join(f'{k}: {v}\r\n' for k,v in headers.items())+'\r\n'
            writer.write(wire.encode()+body); await writer.drain(); writer.close(); await writer.wait_closed()
        self.server=await asyncio.start_server(serve,'127.0.0.1',0); self.port=self.server.sockets[0].getsockname()[1]; self.url=f'http://127.0.0.1:{self.port}/graphql/test'
        self.client=httpx.AsyncClient(follow_redirects=True,transport=httpx.AsyncHTTPTransport(retries=0))
    async def asyncTearDown(self):
        await self.client.aclose(); self.server.close(); await self.server.wait_closed(); self.temp.cleanup()
    def gate(self, **kw): return self.c.RequestGate(self.path, allowed_origins={('http','127.0.0.1',self.port)}, **kw)
    async def get(self, gate, url=None, **kw): return await gate.request(self.client.request,'GET',url or self.url,**kw)
    async def test_only_target_user_result_errors_pass_gate_and_sdk(self):
        try:
            from twscrape.queue_client import QueueClient
            from twscrape.http import Response
        except ImportError: self.skipTest('requires pinned twscrape Linux venv')
        client=QueueClient(None,'UserTweets')
        for code, reason in [(50,'not_found'),(63,'suspended')]:
            for user,path in [(None,{'path':['user','result']}),
                              ({'result':{'__typename':'UserUnavailable','rest_id':'7'}},{})]:
                with self.subTest(code=code,user=user):
                    body={'data':{'user':user},'errors':[{'code':code,'message':'User unavailable',**path}]}
                    self.replies=[(200,{},json.dumps(body).encode())]
                    response=Response(await self.get(self.gate(),self.url+'/UserTweets'))
                    await client._check_rep(response)
                    parsed=self.c.parse_timeline_page(response.json(),'Alice','7','2026-10-03T00:00:00Z','2026-10-04T01:00:00Z')
                    self.assertEqual(parsed['reason'],'account_unavailable')
                    self.assertEqual(parsed['unavailableReason'],reason)
                    self.assertFalse(self.path.exists())

    async def test_nested_and_ambiguous_user_errors_do_not_defer_the_target(self):
        quoted=['user','result','timeline_v2','timeline','instructions',0,'entries',0,'quoted_status_result','user']
        for code in (50,63):
            for fields in ({'path':quoted},{},{'path':None},{'path':'user.result'},{'path':['user','result','core']},
                           {'path':['other','result']},{'path':[]},{'path':['user','result'],'message':None}):
                with self.subTest(code=code,fields=fields):
                    body={'data':{'user':None},'errors':[{'code':code,'message':'User unavailable',**fields}]}
                    self.replies=[(200,{},json.dumps(body).encode())]
                    with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(self.gate(),self.url+'/UserTweets')
                    self.assertEqual(stopped.exception.reason,'unexpected_api_response')
                    self.path.unlink(missing_ok=True)
        self.replies=[(200,{},b'{"data":{},"errors":[{"code":50,"message":"Not found","path":["user","result"]},{"code":144}]}')]
        with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(self.gate(),self.url+'/UserTweets')
        self.assertEqual(stopped.exception.reason,'unexpected_api_response')

    async def test_real_wire_budget_counts_redirects_and_spaces_starts(self):
        self.replies=[(302,{'location':'/graphql/next'},b''),(200,{},b'{"data":{"ok":true}}')]
        gate=self.gate(max_requests=2); await self.get(gate)
        with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(gate)
        self.assertIsNotNone(stopped.exception.next_retry_at)
        self.assertGreater(self.c.instant(stopped.exception.next_retry_at),time.time())
        self.assertFalse(self.path.exists())
        self.assertEqual(len(self.received),2); self.assertGreaterEqual(self.received[1][0]-self.received[0][0],1.9)
        self.assertEqual(gate.count,2)
    async def test_audit_wire_budget_cannot_spill_into_owned_budget_or_clear_cooldown(self):
        self.replies=[(302,{'location':'/graphql/next'},b''),(429,{'retry-after':'1200'},b'')]
        gate=self.gate(max_requests=3)
        with gate.limit_requests(1):
            with self.assertRaises(self.c.ReaderStop) as limited: await self.get(gate)
            self.assertEqual(limited.exception.reason,'audit_request_budget_reached')
            self.assertEqual(len(self.received),1,'the redirect must count against the audit allowance')
            self.assertFalse(self.path.exists(),'local budget must not create a global pause')
        with self.assertRaises(self.c.ReaderStop) as upstream: await self.get(gate)
        self.assertEqual(upstream.exception.reason,'rate_limited')
        self.assertEqual(len(self.received),2)
        self.assertTrue(self.path.exists(),'an actual upstream rate limit must still persist')
    async def test_pause_diagnostics_record_check_codes_and_operation_without_messages(self):
        diagnostics=self.path.with_name('owned-reader-pause-diagnostics.jsonl')
        cases=[
            ((200,{},b'{"errors":[{"code":144,"message":"secret-value"}],"data":{"user":{}}}'),{'check':'graphql_errors','codes':[144],'hasData':True,'status':200}),
            ((503,{},b'upstream'),{'check':'http_status','status':503}),
            ((200,{},b'{"data":null}'),{'check':'graphql_no_data','codes':[],'hasData':False}),
        ]
        for reply,want in cases:
            with self.subTest(want=want['check']):
                for file in (self.path,diagnostics):
                    if file.exists(): file.unlink()
                self.replies=[reply]; gate=self.gate()
                with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(gate)
                self.assertEqual(stopped.exception.reason,'unexpected_api_response')
                lines=diagnostics.read_text(encoding='utf-8').splitlines()
                self.assertEqual(len(lines),1)
                record=json.loads(lines[0])
                self.assertEqual(record['reason'],'unexpected_api_response')
                self.assertEqual(record['operation'],'test')
                for key,value in want.items(): self.assertEqual(record[key],value)
                self.assertNotIn('secret-value',lines[0]); self.assertNotIn('127.0.0.1',lines[0])
                self.assertEqual(diagnostics.stat().st_mode & 0o777,0o600)
    async def test_local_budget_stops_write_no_pause_diagnostics(self):
        diagnostics=self.path.with_name('owned-reader-pause-diagnostics.jsonl')
        self.replies=[(200,{},b'{"data":{"ok":true}}')]
        gate=self.gate(max_requests=1); await self.get(gate)
        with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(gate)
        self.assertEqual(stopped.exception.reason,'request_budget_reached')
        self.assertFalse(diagnostics.exists(),'non-persisted local stops are not upstream evidence')
    async def test_auth_rate_limit_errors_and_malformed_json_pause_no_second_wire(self):
        cases=[(401,{},b'', 'login_or_access_challenge'),(403,{},b'', 'login_or_access_challenge'),(429,{'x-rate-limit-reset':str(int(time.time())+900)},b'', 'rate_limited'),(200,{},b'{"errors":[{"code":88}],"data":{}}','rate_limited'),(200,{},b'not json','unexpected_api_response'),(200,{},b'{"errors":[{"message":"secret-value"}],"data":{}}','unexpected_api_response')]
        for status,headers,body,want in cases:
            with self.subTest(status=status,want=want):
                if self.path.exists(): self.path.unlink()
                self.replies=[(status,headers,body)]; before=len(self.received); gate=self.gate()
                with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(gate)
                self.assertEqual(stopped.exception.reason,want)
                with self.assertRaises(self.c.ReaderStop): await self.get(gate)
                self.assertEqual(len(self.received),before+1)
                self.assertNotIn('secret-value',self.path.read_text())

    async def test_failover_wire_cap_shares_global_budget(self):
        self.replies=[(200,{},b'{"data":{}}')]*20
        gate=self.gate(max_requests=80)
        # Only this local socket test disables waiting; production gate keeps 2s spacing.
        gate.min_interval=0
        await self.get(gate)
        with gate.limit_requests(12,'failover_request_budget_reached'):
            for _ in range(12): await self.get(gate)
            with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(gate)
        self.assertEqual(stopped.exception.reason,'failover_request_budget_reached')
        self.assertEqual(gate.count,13)
        self.assertFalse(self.path.exists())
        gate=self.gate(max_requests=2); gate.min_interval=0
        await self.get(gate)
        with gate.limit_requests(12,'failover_request_budget_reached'):
            await self.get(gate)
            with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(gate)
        self.assertEqual(stopped.exception.reason,'request_budget_reached')
        self.assertEqual(gate.count,2)
    async def test_cross_origin_and_auth_redirects_never_follow(self):
        for location,want in [('https://evil.test/','unexpected_cross_origin_redirect'),('/i/flow/login','login_or_access_challenge')]:
            if self.path.exists(): self.path.unlink()
            self.replies=[(302,{'location':location},b'')]; gate=self.gate(); before=len(self.received)
            with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(gate)
            self.assertEqual(stopped.exception.reason,want); self.assertEqual(len(self.received),before+1)
    async def test_cooldown_survives_process_gate_recreation_and_cannot_be_shortened(self):
        self.path.write_text(json.dumps({'until':time.time()+1800,'reason':'rate_limited'})); original=json.loads(self.path.read_text())['until']
        gate=self.gate()
        with self.assertRaises(self.c.ReaderStop): await self.get(gate)
        self.assertEqual(self.received,[]); self.assertGreaterEqual(json.loads(self.path.read_text())['until'],original)
    async def test_retry_after_header_is_respected_when_rate_reset_is_absent(self):
        self.replies=[(429,{'retry-after':'1200'},b'')]; gate=self.gate(); before=time.time()
        with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(gate)
        self.assertGreaterEqual(self.c.instant(stopped.exception.next_retry_at),before+1199)
    async def test_deadline_checked_after_throttle_before_wire(self):
        self.replies=[(200,{},b'{"data":{"ok":true}}')]; gate=self.gate(deadline_ms=100)
        await self.get(gate)
        with self.assertRaises(self.c.ReaderStop) as stopped: await self.get(gate)
        self.assertEqual(stopped.exception.reason,'cycle_deadline_reached'); self.assertEqual(len(self.received),1)
        self.assertIsNotNone(stopped.exception.next_retry_at)
    async def test_sdk_bootstrap_client_disables_transport_retry_and_automatic_redirect(self):
        try: from twscrape.http import HttpxClient
        except ImportError: self.skipTest('requires pinned twscrape Linux venv')
        bridge=load_bridge(); gate=self.gate(max_requests=1)
        self.replies=[(302,{'location':'/graphql/next'},b'')]
        with bridge.sdk_guards(gate):
            client=HttpxClient()
            try:
                self.assertFalse(client._client.follow_redirects)
                self.assertEqual(client._client._transport._pool._retries,0)
                with self.assertRaises(self.c.ReaderStop): await client.get(self.url)
                self.assertEqual(len(self.received),1)
            finally: await client.aclose()
    async def test_sdk_logged_out_bootstrap_permanently_pauses_before_asset_requests(self):
        try:
            import twscrape.xclid as xclid
            from twscrape.http import HttpxClient
        except ImportError: self.skipTest('requires pinned twscrape Linux venv')
        from unittest.mock import patch
        bridge=load_bridge(); gate=self.gate()
        html='<html><head><script src="https://abs.twimg.com/x-web/entry-client-logged-out-abc.js"></script></head></html>'
        async def offline_page(url,client): return html
        with bridge.sdk_guards(gate), patch.object(xclid,'get_tw_page_text',offline_page):
            with self.assertRaises(self.c.ReaderStop) as stopped:
                await xclid.XClIdGen.create()
        self.assertEqual(stopped.exception.reason,'login_or_access_challenge')
        self.assertIsNone(stopped.exception.next_retry_at)
        self.assertEqual(gate.count,0)
        self.assertEqual(json.loads(self.path.read_text()),{'reason':'login_or_access_challenge','until':None})
    async def test_sdk_queue_exit_marks_logged_out_fixture_inactive_and_retains_locks(self):
        try:
            from twscrape import API
            import twscrape.api as api_module
            import twscrape.xclid as xclid
        except ImportError: self.skipTest('requires pinned twscrape Linux venv')
        from unittest.mock import patch
        import sqlite3
        from loguru import logger
        logger.remove()
        bridge=load_bridge(); gate=self.gate(); db=Path(self.temp.name)/'fixture-session.db'
        api=API(str(db),raise_when_no_account=True,wait_timeout=0,debug=False)
        await api.pool.add_account_cookies('offline_fixture','auth_token=fictional-test-value; ct0=fictional-test-value')
        other='2099-01-01 00:00:00'
        with closing(sqlite3.connect(db)) as connection:
            connection.execute('UPDATE accounts SET locks=?',(json.dumps({'UnrelatedEndpoint':other}),)); connection.commit()
        html='<script src="https://abs.twimg.com/x-web/entry-client-logged-out-abc.js"></script>'
        async def offline_page(url,client): return html
        with bridge.sdk_guards(gate),patch.object(xclid,'get_tw_page_text',offline_page):
            with self.assertRaises(self.c.ReaderStop) as stopped:
                await api._gql_item(api_module.OP_UserTweets,{'userId':'7','count':40})
        self.assertEqual(stopped.exception.reason,'login_or_access_challenge'); self.assertEqual(gate.count,0)
        with closing(sqlite3.connect(db)) as connection:
            active,locks,message=connection.execute('SELECT active,locks,error_msg FROM accounts').fetchone()
        self.assertEqual(active,0); self.assertEqual(message,'Owned reader authentication check failed')
        locks=json.loads(locks); self.assertEqual(locks['UnrelatedEndpoint'],other)
        self.assertIn('UserTweets',locks)
    async def bridge_main_first_fixture(self,incomplete=False,audit_budget=False,audit_rate_limit=False,failover_budget=False,failover_rate=False):
        try: import twscrape
        except ImportError: self.skipTest('requires pinned twscrape Linux venv')
        from unittest.mock import patch
        from types import SimpleNamespace
        bridge=load_bridge(); operations=[]; events=[]
        accounts=[{'username':'Alice'+str(index),'userId':str(7+index),'fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'} for index in range(7)]
        if audit_budget or audit_rate_limit: accounts.append({'username':'Audit','userId':'14','purpose':'audit','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'})
        if failover_budget or failover_rate: accounts.append({'username':'Backup','userId':'14','purpose':'failover','fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'})
        task={'version':1,'runId':'fixture','sessionDbPath':str(Path(self.temp.name)/'offline-unused.db'),'cooldownFilePath':str(self.path),'maxRequests':80,'deadlineMs':180000,'minIntervalMs':2000,'maxPages':5,'accounts':accounts}
        class FixtureAPI:
            def __init__(self,*args,**kwargs): pass
            async def _gql_item(self,operation,variables):
                kind='posts' if operation.endswith('/UserTweets') else 'replies'
                index=int(variables['userId'])-7; operations.append((kind,index))
                if index==7: raise bridge.core.ReaderStop('rate_limited' if audit_rate_limit or failover_rate else 'failover_request_budget_reached' if failover_budget else 'audit_request_budget_reached','2026-10-04T02:00:00Z')
                if kind=='replies' and not (failover_budget or failover_rate): raise bridge.core.ReaderStop('request_budget_reached','2026-10-04T02:00:00Z')
                body={'data':{}} if incomplete and index==3 else page([item(tweet(str(100+index),username='Alice'+str(index),user_id=str(7+index))),cursor('')])
                return SimpleNamespace(json=lambda:body)
        def emit(kind,**fields): events.append({'type':kind,**fields})
        with patch.object(bridge,'session_status',lambda _: {'sessionAvailable':True,'until':None}),patch.object(bridge,'sdk_version',lambda:'0.20.1'),patch.object(twscrape,'API',FixtureAPI):
            await bridge.run(task,emit)
        return operations,events
    async def run_initial_profile(self,body):
        try: import twscrape
        except ImportError: self.skipTest('requires pinned twscrape Linux venv')
        from unittest.mock import patch
        from types import SimpleNamespace
        bridge=load_bridge(); events=[]; calls=[]
        window={'fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        task={'sessionDbPath':str(Path(self.temp.name)/'unused.db'),'cooldownFilePath':str(self.path),
              'maxRequests':80,'deadlineMs':180000,'minIntervalMs':2000,'maxPages':5,
              'accounts':[{**window,'username':'Alice'},{**window,'username':'Bob','userId':'8'}]}
        class FixtureAPI:
            def __init__(self,*args,**kwargs): pass
            async def user_by_login_raw(self,handle):
                calls.append(handle)
                return SimpleNamespace(json=lambda:body)
            async def _gql_item(self,operation,variables):
                calls.append(variables['userId'])
                if operation.endswith('/UserTweetsAndReplies'):
                    raise bridge.core.ReaderStop('request_budget_reached')
                return SimpleNamespace(json=lambda:page([cursor('')]))
        def emit(kind,**fields): events.append({'type':kind,**fields})
        with patch.object(bridge,'session_status',lambda _: {'sessionAvailable':True,'until':None}),patch.object(bridge,'sdk_version',lambda:'0.20.1'),patch.object(twscrape,'API',FixtureAPI):
            await bridge.run(task,emit)
        return calls,events

    async def test_initial_profile_verifies_handle_before_protected_or_unavailable(self):
        for profile in [
            {'__typename':'User','rest_id':'9','core':{'screen_name':'Bob'},'privacy':{'protected':True}},
            {'__typename':'User','rest_id':'9','legacy':{'screen_name':'Bob','protected':True}},
            {'__typename':'UserUnavailable','core':{'screen_name':'Bob'}},
            {'__typename':'UserUnavailable','rest_id':'9'},
            {'__typename':'User','privacy':{'protected':True}},
        ]:
            with self.subTest(profile=profile):
                calls,events=await self.run_initial_profile({'data':{'user':{'result':profile}}})
                self.assertEqual(calls,['Alice'])
                self.assertEqual(events[0]['type'],'paused')
                self.assertEqual(events[0]['reason'],'unexpected_api_response')
                self.assertFalse(any(e.get('reason')=='account_unavailable' for e in events))
                self.path.unlink(missing_ok=True)

    async def test_verified_protected_lookup_does_not_read_timeline(self):
        profile={'__typename':'User','rest_id':'7','core':{'screen_name':'ALICE'},'privacy':{'protected':True}}
        calls,events=await self.run_initial_profile({'data':{'user':{'result':profile}}})
        self.assertEqual(calls,['Alice','8','8'])
        self.assertEqual(events[0]['unavailableReason'],'protected')

    async def test_initial_unavailable_profile_needs_no_id_and_does_not_pause_other_authors(self):
        calls,events=await self.run_initial_profile(UNAVAILABLE)
        self.assertEqual(calls,['Alice','8','8'])
        self.assertEqual([e['type'] for e in events],['account_complete','account_complete','cycle_complete'])
        self.assertEqual(events[0]['reason'],'account_unavailable')
        self.assertEqual(events[0]['unavailableReason'],'unknown')
        self.assertNotIn('userId',events[0])
        self.assertFalse(events[0]['complete'])
        self.assertTrue(events[1]['complete'])
        self.assertEqual(events[2]['completedAccounts'],1)
        self.assertFalse(self.path.exists())

    async def test_bridge_optional_reply_budget_finishes_without_global_pause(self):
        operations,events=await self.bridge_main_first_fixture()
        self.assertEqual(operations[:7],[('posts',index) for index in range(7)])
        self.assertEqual(operations[7],('replies',0))
        completions=[event for event in events if event['type']=='account_complete']
        self.assertEqual(len(completions),7); self.assertTrue(all(event['complete'] for event in completions))
        self.assertTrue(all(event['replyReason']=='request_budget_reached' for event in completions))
        self.assertFalse(any(event['type']=='paused' for event in events)); self.assertEqual(events[-1]['type'],'cycle_complete')
    async def test_bridge_main_incomplete_keeps_global_budget_pause(self):
        operations,events=await self.bridge_main_first_fixture(incomplete=True)
        self.assertEqual(operations[:7],[('posts',index) for index in range(7)])
        completions=[event for event in events if event['type']=='account_complete']
        self.assertEqual(sum(event['complete'] for event in completions),6)
        pauses=[event for event in events if event['type']=='paused']
        self.assertEqual(len(pauses),1); self.assertEqual(pauses[0]['reason'],'request_budget_reached')
        self.assertEqual(events[-1]['type'],'cycle_complete')
    async def test_bridge_audit_budget_does_not_pause_completed_owned_windows(self):
        operations,events=await self.bridge_main_first_fixture(audit_budget=True)
        self.assertEqual(operations,[('posts',index) for index in [0,7,1,2,3,4,5,6]]+[('replies',0)])
        completions=[event for event in events if event['type']=='account_complete']
        owned=[event for event in completions if event.get('purpose')!='audit']
        self.assertEqual(len(owned),7); self.assertTrue(all(event['complete'] for event in owned))
        audit=next(event for event in completions if event.get('purpose')=='audit')
        self.assertFalse(audit['complete']); self.assertEqual(audit['reason'],'audit_request_budget_reached')
        self.assertFalse(any(event['type']=='paused' for event in events))
        self.assertEqual(events[-1]['type'],'cycle_complete')
    async def test_bridge_audit_rate_limit_still_pauses_all_network_requests(self):
        operations,events=await self.bridge_main_first_fixture(audit_rate_limit=True)
        self.assertEqual(operations,[('posts',0),('posts',7)])
        pauses=[event for event in events if event['type']=='paused']
        self.assertEqual(len(pauses),1); self.assertEqual(pauses[0]['reason'],'rate_limited')
        self.assertEqual(events[-1]['type'],'cycle_complete')

    async def test_bridge_failover_local_budget_does_not_pause_completed_primary(self):
        operations,events=await self.bridge_main_first_fixture(failover_budget=True)
        self.assertEqual(operations,[('posts',i) for i in range(7)]+[('replies',i) for i in range(7)]+[('posts',7)])
        primary=[e for e in events if e['type']=='account_complete' and e.get('purpose')!='failover']
        self.assertEqual(len(primary),7); self.assertTrue(all(e['complete'] for e in primary))
        self.assertFalse(any(e['type']=='paused' for e in events))
        self.assertEqual(events[-1]['type'],'cycle_complete')

    async def test_bridge_cover_budget_stop_never_pauses_completed_primary(self):
        # PM #98: the real bridge.run; the cover author runs last and exhausting the budget there is no pause.
        try: import twscrape
        except ImportError: self.skipTest('requires pinned twscrape Linux venv')
        from unittest.mock import patch
        from types import SimpleNamespace
        bridge=load_bridge(); operations=[]; events=[]
        window={'fromAt':'2026-10-03T00:00:00Z','throughAt':'2026-10-04T01:00:00Z'}
        accounts=[{'username':'Cover','userId':'20','purpose':'cover',**window}]+[{'username':'Alice'+str(i),'userId':str(7+i),**window} for i in range(3)]
        task={'version':1,'runId':'fixture','sessionDbPath':str(Path(self.temp.name)/'offline-unused.db'),'cooldownFilePath':str(self.path),'maxRequests':80,'deadlineMs':180000,'minIntervalMs':2000,'maxPages':5,'accounts':accounts}
        class FixtureAPI:
            def __init__(self,*args,**kwargs): pass
            async def _gql_item(self,operation,variables):
                kind='posts' if operation.endswith('/UserTweets') else 'replies'
                operations.append((variables['userId'],kind))
                if variables['userId']=='20': raise bridge.core.ReaderStop('request_budget_reached','2026-10-04T02:00:00Z')
                return SimpleNamespace(json=lambda:page([cursor('')]))
        def emit(kind,**fields): events.append({'type':kind,**fields})
        with patch.object(bridge,'session_status',lambda _: {'sessionAvailable':True,'until':None}),patch.object(bridge,'sdk_version',lambda:'0.20.1'),patch.object(twscrape,'API',FixtureAPI):
            await bridge.run(task,emit)
        self.assertEqual(operations,[(str(7+i),'posts') for i in range(3)]+[(str(7+i),'replies') for i in range(3)]+[('20','posts')])
        self.assertFalse(any(e['type']=='paused' for e in events))
        primary=[e for e in events if e['type']=='account_complete' and e.get('purpose')!='cover']
        self.assertEqual(len(primary),3); self.assertTrue(all(e['complete'] for e in primary))
        self.assertEqual(events[-1]['type'],'cycle_complete')

    async def test_bridge_failover_rate_limit_still_pauses_globally(self):
        operations,events=await self.bridge_main_first_fixture(failover_rate=True)
        self.assertEqual(operations[-1],('posts',7))
        self.assertEqual([e['reason'] for e in events if e['type']=='paused'],['rate_limited'])
        self.assertEqual(events[-1]['type'],'cycle_complete')

if __name__ == '__main__': unittest.main(verbosity=2)

"""Pure timeline selection, pagination, and bounded HTTP transport policy."""
import asyncio
from contextlib import contextmanager, nullcontext
from datetime import datetime, timezone
import email.utils
import json
import math
import os
from pathlib import Path
import re
import tempfile
import time
from urllib.parse import urljoin, urlparse

USERNAME = re.compile(r'[A-Za-z0-9_]{1,15}')
IDENTIFIER = re.compile(r'[1-9][0-9]{0,24}')

def iso_now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')

def instant(value):
    if not isinstance(value, str): raise ValueError('invalid_date')
    result = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if result.tzinfo is None: raise ValueError('invalid_date')
    return result.timestamp()

# 'cover' (PM #98) = another collector's authors read on its behalf: posts only, after everything else.
TASK_PURPOSES=('audit','failover','retry','cover')

def required_owned(accounts):
    """Authors whose completion decides whether a budget/deadline stop is a pause."""
    return {account['username'].lower() for account in accounts if account.get('purpose') not in TASK_PURPOSES}

def budget_stop_is_pause(completed_owned,required,reason):
    return completed_owned!=len(required) or reason not in ('request_budget_reached','cycle_deadline_reached')

def validate_task(task):
    if not isinstance(task, dict) or task.get('version') != 1: raise ValueError('invalid_protocol')
    if not isinstance(task.get('runId'), str) or not 1 <= len(task['runId']) <= 128: raise ValueError('invalid_run_id')
    for key in ('sessionDbPath', 'cooldownFilePath'):
        if not isinstance(task.get(key), str) or not task[key] or len(task[key]) > 4096: raise ValueError('invalid_private_path')
    if task.get('mode') == 'doctor': return task
    for key, low, high in [('maxRequests',1,80),('deadlineMs',1,180000),('minIntervalMs',2000,180000),('maxPages',1,5)]:
        value = task.get(key)
        if type(value) is not int or not low <= value <= high: raise ValueError('invalid_budget')
    accounts = task.get('accounts')
    if not isinstance(accounts, list) or not 1 <= len(accounts) <= 100: raise ValueError('invalid_accounts')
    names = set()
    for account in accounts:
        if not isinstance(account, dict) or not USERNAME.fullmatch(account.get('username', '')): raise ValueError('invalid_account')
        if 'purpose' in account and account['purpose'] not in TASK_PURPOSES: raise ValueError('invalid_account_purpose')
        name = account['username'].lower()
        if name in names: raise ValueError('duplicate_account')
        names.add(name)
        if account.get('userId') is not None and not IDENTIFIER.fullmatch(str(account['userId'])): raise ValueError('invalid_user_id')
        if instant(account.get('fromAt')) >= instant(account.get('throughAt')): raise ValueError('invalid_window')
        if 'deletedTweetIds' in account:
            deleted = account['deletedTweetIds']
            if not isinstance(deleted, list) or len(deleted) > 200 or any(not isinstance(value, str) or not IDENTIFIER.fullmatch(value) for value in deleted) or len(set(deleted)) != len(deleted):
                raise ValueError('invalid_deleted_evidence')
    return task

def unwrap(result):
    if not isinstance(result, dict): return {}
    if result.get('__typename') == 'TweetWithVisibilityResults':
        result = result.get('tweet')
        # X sometimes omits the child typename in this explicit full-tweet wrapper.
        # This exception never applies to arbitrary untyped nodes or preview wrappers.
        if isinstance(result,dict) and '__typename' not in result:
            identifier=str(result.get('rest_id','')); legacy=result.get('legacy'); author=tweet_author(result)
            if not IDENTIFIER.fullmatch(identifier) or not isinstance(legacy,dict) or author is None: return {}
            if legacy.get('id_str')!=identifier or legacy.get('user_id_str')!=author['userId']: return {}
            if legacy.get('truncated') is True and 'note_tweet' not in result: return {}
            text=nested(result,'note_tweet','note_tweet_results','result','text') if 'note_tweet' in result else legacy.get('full_text')
            if not isinstance(text,str): return {}
            try:
                created=email.utils.parsedate_to_datetime(legacy.get('created_at'))
                if created.tzinfo is None: return {}
            except (TypeError,ValueError,OverflowError): return {}
            result={**result,'__typename':'Tweet'}
    return result if isinstance(result, dict) and result.get('__typename') == 'Tweet' else {}

def nested(obj, *keys):
    for key in keys:
        if not isinstance(obj, dict): return None
        obj = obj.get(key)
    return obj

# Optional operator-evidence sink, set by the bridge to RequestGate.record_structure.
DIAGNOSTIC_SINK=None

# Records handed to the sink so far (PM #102: lets a group record point at the username-bearing records before it).
_DIAGNOSTIC_WRITES=[0]

def record_diagnostic(kind,detail):
    sink=DIAGNOSTIC_SINK
    if sink is None: return
    try:
        _DIAGNOSTIC_WRITES[0]+=1
        sink(kind,detail)
    except Exception: pass

# PM #102: one record per final unconfirmed group of a timeline page, so the source entry's shape and what the
# TweetDetail check found sit in the same line. Fixed enums, booleans and bounded counts only: never text, tombstone
# wording, usernames, tweet or entry IDs, URLs, cursor values, raw keys or exception text. Unknown values become
# 'other', absent ones 'missing'. Pure observation: nothing here may change parsing, verification or requests.
GROUP_DIAGNOSTIC_KIND='unconfirmed_group'
GROUP_RECORDS_PER_PAGE=6
GROUP_FAILURES_PER_RECORD=3
_ENTRY_TYPES=frozenset({'TimelineTimelineItem','TimelineTimelineModule','TimelineTimelineCursor'})
_ITEM_TYPES=frozenset({'TimelineTweet','TimelineTombstone','TimelineTimelineCursor','TimelineUser','TimelineTimelineModule'})
_RESULT_TYPES=frozenset({'Tweet','TweetWithVisibilityResults','TweetTombstone','TweetUnavailable','TweetPreviewDisplay'})
_DISPLAY_TYPES=frozenset({'VerticalConversation','Vertical','VerticalGrid','Carousel'})
_REASONS=frozenset({'unparsed_entry','unknown_conversation_module','timeline_structure_unrecognized','author_mismatch','protected_account'})
_ERRORS=frozenset({'unparsed_entry','author_mismatch','incomplete_content','invalid_date','invalid_media','protected_account',
    'canonical_focal_unconfirmed','canonical_structure_unrecognized'})
_SOURCES=frozenset({'profile_mismatch','instruction_invalid','instruction_entries_invalid','instruction_unknown','entry_not_object',
    'content_not_object','cursor_invalid','entry_type_unknown','module_unfocused','module_unrecognized','module_focal_missing',
    'module_focal_multiple','standalone_result_unusable','standalone_entry_id_unmatched','focal_result_unusable','feed_invalid',
    'feed_author_mismatch'})
_OUTCOMES=('feed_in_window','feed_outside_window','feed_other_author','no_feed','excluded_deleted','excluded_recorded_delete',
    'excluded_subscriber','excluded_empty_result','unconfirmed')
_TIMELINES=frozenset({'posts','replies'})
_PURPOSES=frozenset({'owned',*TASK_PURPOSES})

def _enum(value,allowed):
    if value is None: return 'missing'
    return value if isinstance(value,str) and value in allowed else 'other'

def _bounded(value,cap=50):
    return min(max(int(value),0),cap)

def _field_shape(container,key):
    if not isinstance(container,dict): return 'parent_not_object'
    if key not in container: return 'missing'
    value=container[key]
    return 'null' if value is None else 'object' if isinstance(value,dict) else 'not_object'

def _item_digest(item_content):
    """itemContent shape down to tweet_results.result (and a wrapper's inner tweet), as enums."""
    if not isinstance(item_content,dict): return {'itemType':'missing' if item_content is None else 'other','tweetResults':'parent_not_object'}
    tweet_results=item_content.get('tweet_results')
    digest={'itemType':_enum(item_content.get('itemType') or item_content.get('__typename'),_ITEM_TYPES),
            'tweetResults':_field_shape(item_content,'tweet_results'),'resultShape':_field_shape(tweet_results,'result')}
    raw=tweet_results.get('result') if isinstance(tweet_results,dict) else None
    if isinstance(raw,dict):
        digest['resultType']=_enum(raw.get('__typename'),_RESULT_TYPES)
        if raw.get('__typename') in ('TweetWithVisibilityResults','TweetPreviewDisplay'):
            inner=raw.get('tweet'); shape=_field_shape(raw,'tweet')
            digest['innerType']=('untyped' if '__typename' not in inner else _enum(inner.get('__typename'),_RESULT_TYPES)) if isinstance(inner,dict) else shape
    return digest

def _module_digest(content,metadata,values):
    items=values if isinstance(values,list) else []
    identifiers=metadata.get('allTweetIds') if isinstance(metadata,dict) else None
    inline=set()
    for module_item in items:
        raw=nested(module_item,'item','itemContent','tweet_results','result')
        if isinstance(raw,dict) and raw.get('__typename') in ('TweetWithVisibilityResults','TweetPreviewDisplay'): raw=raw.get('tweet')
        if isinstance(raw,dict) and isinstance(raw.get('rest_id'),str): inline.add(raw['rest_id'])
    digest={'displayType':_enum(content.get('displayType'),_DISPLAY_TYPES),
            'hasFocal':isinstance(metadata,dict) and isinstance(metadata.get('focalTweetId'),str),
            'itemsShape':'list' if isinstance(values,list) else 'missing' if values is None else 'other',
            'inlineCount':_bounded(len(items)),
            'itemTypes':sorted({_enum(nested(item,'item','itemContent','itemType') or nested(item,'item','itemContent','__typename'),_ITEM_TYPES) for item in items})[:4]}
    if isinstance(identifiers,list):
        digest['candidateCount']=_bounded(len(identifiers))
        digest['inlineCandidates']=_bounded(sum(1 for value in dict.fromkeys(str(value) for value in identifiers) if value in inline))
    return digest

def _trace_quarantine(trace,source,reason,index=None,group=None,entry_type=None,item_content=None,module=None,error=None,selection=None):
    """Note one quarantine increment of parse_timeline_page (never raises, never touches the page)."""
    if trace is None: return
    try:
        note={'source':_enum(source,_SOURCES),'groupReason':_enum(reason,_REASONS),'_group':group}
        if index is not None: note['firstEntryIndex']=_bounded(index,100)
        if entry_type is not None or source not in ('profile_mismatch','instruction_invalid','instruction_entries_invalid','instruction_unknown','entry_not_object','content_not_object'):
            note['entryType']=_enum(entry_type,_ENTRY_TYPES)
        if selection is not None: note['selection']='focal' if selection=='focal' else 'standalone'
        if item_content is not None or source in ('standalone_result_unusable','standalone_entry_id_unmatched','focal_result_unusable','feed_invalid','feed_author_mismatch'):
            note.update(_item_digest(item_content))
        if module is not None: note.update(_module_digest(*module))
        if error is not None: note['feedError']=_enum(str(error),_ERRORS)
        if group is not None:
            note['requireAuthor']=bool(group.get('requireAuthor')); note['requiredCount']=_bounded(len(group.get('identifiers') or ()))
        trace['groups'].append(note)
    except Exception: pass

def _detail_failure_digest(body,identifier,error,recorded_delete):
    """Why TweetDetail could not confirm one requested tweet, as enums (no tombstone wording, no IDs)."""
    digest={'error':_enum(str(error),_ERRORS),'exactEntry':False,'entryCount':0,'hasTombstone':False,'recordedDelete':bool(recorded_delete)}
    instructions=nested(body,'data','threaded_conversation_with_injections_v2','instructions')
    for instruction in instructions if isinstance(instructions,list) else []:
        entries=instruction.get('entries') if isinstance(instruction,dict) and instruction.get('type')=='TimelineAddEntries' else [instruction.get('entry')] if isinstance(instruction,dict) else []
        for entry in entries if isinstance(entries,list) else []:
            if not isinstance(entry,dict): continue
            digest['entryCount']+=1
            if entry.get('entryId')!='tweet-'+identifier: continue
            digest['exactEntry']=True
            item_content=nested(entry,'content','itemContent')
            digest.update(_item_digest(item_content))
            raw=nested(item_content,'tweet_results','result')
            digest['hasTombstone']=isinstance(nested(item_content,'tombstoneInfo'),dict) or (isinstance(raw,dict) and isinstance(raw.get('tombstone'),dict))
    digest['entryCount']=_bounded(digest['entryCount'])
    return digest

def _detail_note(report,group):
    if report is None: return None
    try: return report.setdefault(id(group),{'lookups':0,'cacheHits':0,'outcomes':{},'failures':[],'confirmed':False,'done':False})
    except Exception: return None

def _detail_tag(note,outcome):
    if note is None: return
    try: note['outcomes'][outcome]=note['outcomes'].get(outcome,0)+1
    except Exception: pass

def _emit_group_records(trace,report,page,quarantined_before,page_number,timeline,purpose,writes_before,interrupted=False):
    """Write one merged record per distinct shape of the page's final unconfirmed groups (never raises)."""
    sink=DIAGNOSTIC_SINK
    if trace is None or sink is None: return
    try:
        report=report or {}
        confirmed_groups=sum(1 for group in page.get('resolutions') or () if (report.get(id(group)) or {}).get('confirmed'))
        merged={}
        for note in trace['groups']:
            group=note.get('_group'); detail=report.get(id(group)) if group is not None else None
            if detail is not None and detail.get('confirmed'): continue
            record={key:value for key,value in note.items() if key not in ('_group','firstEntryIndex')}
            if group is None: record['detailPath']='not_applicable'
            elif detail is None: record['detailPath']='interrupted' if interrupted else 'not_requested'
            else:
                record['detailPath']='completed' if detail.get('done') else 'interrupted'
                record['lookups']=_bounded(detail['lookups']); record['cacheHits']=_bounded(detail['cacheHits'])
                record['outcomes']={key:_bounded(detail['outcomes'][key]) for key in _OUTCOMES if detail['outcomes'].get(key)}
                failures={}
                for failure in detail['failures']:
                    key=json.dumps(failure,sort_keys=True)
                    if key in failures: failures[key]['count']+=1
                    else: failures[key]={**failure,'count':1}
                record['failures']=[{**value,'count':_bounded(value['count'])} for value in list(failures.values())[:GROUP_FAILURES_PER_RECORD]]
            key=json.dumps(record,sort_keys=True)
            if key in merged: merged[key]['count']+=1
            else: merged[key]={**record,'count':1,'firstEntryIndex':note.get('firstEntryIndex')}
        if not merged: return
        groups=sum(value['count'] for value in merged.values())
        common={'timeline':_enum(timeline,_TIMELINES),'purpose':_enum(purpose or 'owned',_PURPOSES),'page':_bounded(page_number,10),
                'pageEntries':_bounded(trace.get('entries',0),100),'pageReason':_enum(page.get('reason'),_REASONS) if page.get('reason') is not None else None,
                'pageQuarantined':_bounded(page.get('quarantined',0),100),'pageConfirmedGroups':_bounded(confirmed_groups),
                'pageGroups':_bounded(groups,100),'pageShapes':_bounded(len(merged)),
                'unattributed':_bounded(max(0,quarantined_before-len(trace['groups'])),100),'interrupted':bool(interrupted),
                'precedingRecords':_bounded(_DIAGNOSTIC_WRITES[0]-writes_before,100)}
        for index,record in enumerate(list(merged.values())[:GROUP_RECORDS_PER_PAGE]):
            if record.get('firstEntryIndex') is None: record.pop('firstEntryIndex',None)
            record['count']=_bounded(record['count'],100)
            sink(GROUP_DIAGNOSTIC_KIND,{**common,**record,'pageRecordIndex':index})
    except Exception: pass

def conversation_module_shape(username,content,metadata,values):
    # Shape only: never tweet text, IDs, URLs or user data beyond the scanned handle.
    items=values if isinstance(values,list) else []
    item_types=sorted({str(nested(item,'item','itemContent','itemType') or nested(item,'item','itemContent','__typename') or type(item).__name__)[:40] for item in items})[:8]
    identifiers=metadata.get('allTweetIds') if isinstance(metadata,dict) else None
    return {'username':str(username)[:32],'displayType':str(content.get('displayType'))[:40],
        'hasFocal':isinstance(metadata,dict) and isinstance(metadata.get('focalTweetId'),str),
        'allTweetIdCount':len(identifiers) if isinstance(identifiers,list) else None,
        'itemCount':len(items),'itemTypes':item_types,
        'metadataKeys':sorted(str(key)[:40] for key in metadata.keys())[:10] if isinstance(metadata,dict) else []}

def profile_handles(user):
    # Validate every supplied handle, including conflicting legacy and core fields.
    return [part['screen_name'] for part in (user,user.get('core'),user.get('legacy'))
            if isinstance(part,dict) and 'screen_name' in part]

def target_user_error(body):
    """Permit only a single user-level error through the transport gate.
    Attribution still requires checking the profile against the requested identity.
    """
    errors=body.get('errors')
    if not isinstance(errors,list) or len(errors)!=1: return None
    error=errors[0]
    if type(nested(error,'code')) is not int or not isinstance(error.get('message'),str): return None
    user=nested(body,'data','user','result')
    if user is not None and nested(user,'__typename')!='UserUnavailable': return None
    if 'path' in error:
        if error['path']!=['user','result']: return None
    elif not user or ('rest_id' not in user and not profile_handles(user)):
        return None
    return {50:'not_found',63:'suspended'}.get(error['code'])

def matches_profile(user,username,user_id,*,require_identity):
    """Reject any conflicting identifier, even when another field matches."""
    handles=profile_handles(user)
    if any(not isinstance(name,str) or name.lower()!=username.lower() for name in handles):
        return False
    if 'rest_id' in user:
        identifier=user['rest_id']
        if not isinstance(identifier,str) or not IDENTIFIER.fullmatch(identifier): return False
        if user_id is not None: return identifier==str(user_id)
        # A first handle lookup has no cached ID to compare with a lone rest_id.
        return bool(handles)
    return bool(handles) or not require_identity

def target_user_status(body,username,user_id=None):
    """Return a local failure only for the requested profile, never a nested user."""
    user=nested(body,'data','user','result')
    if not isinstance(user,dict):
        return target_user_error(body) if isinstance(body,dict) else None
    protected=nested(user,'privacy','protected') is True or nested(user,'legacy','protected') is True
    if not matches_profile(user,username,user_id,require_identity=protected):
        return 'author_mismatch'
    if body.get('errors'): return target_user_error(body)
    if protected: return 'protected'
    # X can return a bare UserUnavailable with no ID, handle or more specific reason.
    typename=user.get('__typename')
    if typename=='UserNotFound': return 'not_found'
    if typename=='UserSuspended': return 'suspended'
    if typename!='UserUnavailable': return None
    reason=user.get('reason')
    key=reason.lower().replace('_','') if isinstance(reason,str) else ''
    return {'protected':'protected','suspended':'suspended','notfound':'not_found',
            'usernotfound':'not_found','deactivated':'deactivated'}.get(key,'unknown')

def timeline_instructions(body):
    # Deliberately follow known timeline paths; never recurse into quoted tweets.
    user = nested(body, 'data', 'user', 'result')
    for path in [('timeline_v2','timeline','instructions'),('timeline','timeline','instructions'),('timeline','instructions'),('timeline_response','timeline','instructions')]:
        value = nested(user, *path)
        if isinstance(value, list): return value
    return None

def tweet_author(result):
    user = nested(result, 'core', 'user_results', 'result')
    if not isinstance(user, dict): return None
    legacy, core = user.get('legacy', {}), user.get('core', {})
    username = core.get('screen_name') or legacy.get('screen_name')
    identifier = str(user.get('rest_id', ''))
    if not isinstance(username, str) or not USERNAME.fullmatch(username) or not IDENTIFIER.fullmatch(identifier): return None
    return {'username':username,'userId':identifier,'displayName':core.get('name') or legacy.get('name') or username,
            'userAvatar': nested(user, 'avatar', 'image_url') or legacy.get('profile_image_url_https') or ''}

def candidate_outside_window(result,identifier,user_id,lower,upper):
    # Only raw identity/date evidence can exclude a candidate, never module order.
    if isinstance(result,dict) and result.get('__typename')=='TweetPreviewDisplay': result=result.get('tweet')
    else: result=unwrap(result)
    if not isinstance(result,dict) or str(result.get('rest_id',''))!=identifier: return False
    author=tweet_author(result)
    if author is None: return False
    legacy=result.get('legacy') or {}
    if str(legacy.get('user_id_str',author['userId']))!=author['userId']: return False
    raw_date=legacy.get('created_at') or result.get('created_at')
    try:
        created=email.utils.parsedate_to_datetime(raw_date)
        if created.tzinfo is None: return False
        timestamp=created.timestamp()
    except (TypeError,ValueError,OverflowError): return False
    return author['userId']!=str(user_id) or timestamp<lower or timestamp>upper

def snowflake_timestamp(identifier):
    # Twitter's published Snowflake epoch and 22-bit worker/sequence suffix.
    # Restrict this fallback to modern signed-64-bit IDs from allTweetIds.
    if not isinstance(identifier,str) or not re.fullmatch(r'[1-9][0-9]{17,18}',identifier): return None
    value=int(identifier)
    if value>=1<<63: return None
    timestamp=((value>>22)+1288834974657)/1000
    if not 1293840000<=timestamp<=time.time()+60: return None
    return timestamp

def snowflake_outside_window(identifier,lower,upper):
    timestamp=snowflake_timestamp(identifier)
    # Leave a minute before the lower edge for clock and timestamp precision.
    # An edit ID can postdate throughAt while its original creation is in-window.
    # Exclusion never establishes author, full content, focal position, or boundary.
    return timestamp is not None and timestamp+60<lower

def media_items(result):
    media = nested(result, 'legacy', 'extended_entities', 'media') or []
    if not isinstance(media, list): raise ValueError('invalid_media')
    output = []
    for item in media:
        if not isinstance(item, dict): raise ValueError('invalid_media')
        kind = {'photo':'image','video':'video','animated_gif':'gif'}.get(item.get('type'))
        url = item.get('media_url_https')
        if kind is None or not isinstance(url, str) or not url.startswith('https://'): raise ValueError('invalid_media')
        info = item.get('original_info') or nested(item,'sizes','large') or {}
        width,height=info.get('width',info.get('w')),info.get('height',info.get('h'))
        output.append({'kind':kind,'mimeType':'image/jpeg' if kind=='image' else 'video/mp4','previewUrl':url,
                       'label':item.get('ext_alt_text') or kind,'width':width if type(width) is int and width>=0 else None,'height':height if type(height) is int and height>=0 else None})
        variants = nested(item, 'video_info', 'variants') or []
        mp4s = [variant for variant in variants if isinstance(variant, dict) and variant.get('content_type') == 'video/mp4' and str(variant.get('url', '')).startswith('https://')]
        if mp4s:
            output[-1]['playbackUrl'] = max(mp4s, key=lambda variant: variant.get('bitrate') or 0)['url']
    return output

def tweet_feed(result, parents=None, depth=0):
    result = unwrap(result)
    if not result or depth > 3: raise ValueError('unparsed_entry')
    # A cached profile ID does not prove the author is still public. The root's
    # own embedded author state supplies this check without another X request.
    user = nested(result, 'core', 'user_results', 'result')
    if depth == 0 and (nested(user, 'privacy', 'protected') is True or nested(user, 'legacy', 'protected') is True):
        raise ValueError('protected_account')
    identifier, author, legacy = str(result.get('rest_id','')), tweet_author(result), result.get('legacy')
    if not IDENTIFIER.fullmatch(identifier) or author is None or not isinstance(legacy,dict): raise ValueError('unparsed_entry')
    if str(legacy.get('id_str',identifier)) != identifier or str(legacy.get('user_id_str',author['userId'])) != author['userId']: raise ValueError('author_mismatch')
    note = result.get('note_tweet')
    if note is not None:
        text = nested(note,'note_tweet_results','result','text')
        if not isinstance(text,str): raise ValueError('incomplete_content')
    else:
        text = legacy.get('full_text')
        if legacy.get('truncated') is True: raise ValueError('incomplete_content')
    if not isinstance(text,str): raise ValueError('incomplete_content')
    try:
        created = email.utils.parsedate_to_datetime(legacy['created_at'])
        if created.tzinfo is None: raise ValueError('invalid_date')
    except (KeyError, TypeError, ValueError): raise ValueError('invalid_date') from None
    username = author['username']
    output = {'id':identifier,'userId':author['userId'],'text':text,'createdAt':created.astimezone(timezone.utc).isoformat(timespec='seconds').replace('+00:00','Z'),
              'username':username,'displayName':author['displayName'],'profileUrl':f'https://x.com/{username}',
              'userAvatar':author['userAvatar'],'tweetUrl':f'https://x.com/{username}/status/{identifier}',
              'media':media_items(result),'translation':None,'quotedTweet':None,'contentSource':'owned-reader','contentComplete':True,
              'origin':'watch','queryLabel':'owned-reader / full','hashtags':[],
              'likes':0,'retweets':0,'replies':0,'quotes':0,'views':0}
    for output_key, source in [('likes','favorite_count'),('retweets','retweet_count'),('replies','reply_count'),('quotes','quote_count')]:
        value = legacy.get(source,0); output[output_key] = value if type(value) is int and value >= 0 else 0
    views = nested(result,'views','count')
    if isinstance(views,(str,int)) and str(views).isdigit(): output['views']=int(views)
    output['hashtags']=[x['text'] for x in nested(legacy,'entities','hashtags') or [] if isinstance(x,dict) and isinstance(x.get('text'),str)]
    quote = nested(result,'quoted_status_result','result') or nested(legacy,'quoted_status_result','result')
    relation = 'quote'
    reply_id = legacy.get('in_reply_to_status_id_str')
    if reply_id:
        output['inReplyToTweetId'] = str(reply_id)
        output['inReplyToUsername'] = legacy.get('in_reply_to_screen_name')
        output['eventType'] = 'NEW_TWEET_REPLY'
    if quote is None and reply_id and parents:
        quote = parents.get(str(reply_id)); relation='reply'
    if quote:
        try:
            context = tweet_feed(quote, depth=depth+1)
            output['quotedTweet'] = {key:context[key] for key in ('id','text','createdAt','username','displayName','profileUrl','userAvatar','tweetUrl','media','translation')}
            output['quotedTweet']['relation']=relation
            output['quotedTweet']['contentComplete']=True
            output['quotedTweet']['contentSource']='owned-reader'
            if context.get('contentVersion'): output['quotedTweet']['contentVersion']=context['contentVersion']
        except ValueError:
            # Inaccessible context is explicitly incomplete; never invent full text.
            output['contextComplete']=False
    elif legacy.get('quoted_status_id_str'):
        output['contextComplete']=False
    if quote and relation=='quote': output['eventType']='NEW_TWEET_QUOTE'
    if 'eventType' not in output: output['eventType']='NEW_TWEET'
    control = result.get('edit_control') or legacy.get('edit_control')
    identifiers = control.get('edit_tweet_ids') if isinstance(control,dict) else None
    if isinstance(identifiers,list) and len(identifiers)>1 and all(isinstance(x,str) and IDENTIFIER.fullmatch(x) for x in identifiers) and identifier==identifiers[-1]:
        output['contentVersion']=identifier
    return output

def parse_timeline_page(body, username, user_id, from_at, through_at, trace=None):
    # trace (PM #102, optional): receives a sanitized note per quarantine; the returned page never depends on it.
    output = {'tweets':[],'quarantined':0,'complete':False,'cursor':None,'reason':None,'boundary':False,'terminated':False,'resolutions':[],'subscriberExcludedTweetIds':[]}
    unavailable=target_user_status(body,username,user_id)
    if unavailable=='author_mismatch':
        _trace_quarantine(trace,'profile_mismatch','author_mismatch')
        return {**output,'reason':'author_mismatch','quarantined':1}
    if unavailable:
        return {**output,'reason':'account_unavailable','unavailableReason':unavailable}
    instructions = timeline_instructions(body)
    if instructions is None:
        output['reason']='timeline_structure_unrecognized'; return output
    entries, terminated, cursor_seen = [], False, False
    for instruction in instructions:
        if not isinstance(instruction,dict): output['reason']='timeline_structure_unrecognized'; output['quarantined']+=1; _trace_quarantine(trace,'instruction_invalid','timeline_structure_unrecognized'); continue
        kind=instruction.get('type')
        if kind=='TimelineTerminateTimeline' and instruction.get('direction')=='Bottom': terminated=True
        elif kind in ('TimelineAddEntries','TimelinePinEntry','TimelineReplaceEntry'):
            values=instruction.get('entries') if kind=='TimelineAddEntries' else [instruction.get('entry')]
            if not isinstance(values,list): output['quarantined']+=1; output['reason']='timeline_structure_unrecognized'; _trace_quarantine(trace,'instruction_entries_invalid','timeline_structure_unrecognized'); continue
            entries.extend((value, kind=='TimelinePinEntry') for value in values)
        elif kind in ('TimelineClearCache','TimelineShowAlert','TimelineShowCover'): continue
        else: output['quarantined']+=1; output['reason']='timeline_structure_unrecognized'; _trace_quarantine(trace,'instruction_unknown','timeline_structure_unrecognized')
    lower, upper = instant(from_at), instant(through_at)
    if trace is not None: trace['entries']=len(entries)
    for entry_index, (entry, pin_instruction) in enumerate(entries):
        if not isinstance(entry,dict): output['quarantined']+=1; output['reason']='unparsed_entry'; _trace_quarantine(trace,'entry_not_object','unparsed_entry',entry_index); continue
        entry_id, content = str(entry.get('entryId','')),entry.get('content') or {}
        if not isinstance(content,dict): output['quarantined']+=1; output['reason']='unparsed_entry'; _trace_quarantine(trace,'content_not_object','unparsed_entry',entry_index); continue
        entry_type = content.get('entryType') or content.get('__typename')
        if entry_type=='TimelineTimelineCursor':
            if content.get('cursorType')=='Bottom':
                value=content.get('value')
                if not isinstance(value,str): output['quarantined']+=1; output['reason']='unparsed_entry'; _trace_quarantine(trace,'cursor_invalid','unparsed_entry',entry_index,entry_type=entry_type)
                else: output['cursor']=value or None; cursor_seen=True; terminated |= value==''
            continue
        if entry_id.startswith(('who-to-follow-','promoted-','messageprompt-')): continue
        candidates, parents, selection = [], {}, 'standalone'
        if entry_type=='TimelineTimelineItem':
            item_content=content.get('itemContent') or {}
            if not isinstance(item_content,dict): item_content={}
            if item_content.get('promotedMetadata'): continue
            candidates=[(nested(item_content,'tweet_results','result'),item_content)]
        elif entry_type=='TimelineTimelineModule':
            metadata=nested(content,'metadata','conversationMetadata') or {}
            focal=metadata.get('focalTweetId') if isinstance(metadata,dict) else None
            values=content.get('items') or content.get('moduleItems')
            if content.get('displayType')!='VerticalConversation' or not isinstance(focal,str) or not IDENTIFIER.fullmatch(focal) or not isinstance(values,list):
                identifiers=metadata.get('allTweetIds') if isinstance(metadata,dict) else None
                if content.get('displayType')=='VerticalConversation' and isinstance(identifiers,list) and identifiers and len(identifiers)<=50 and all(isinstance(value,str) and IDENTIFIER.fullmatch(value) for value in identifiers):
                    inline={}; inline_deleted=set(); referenced=set()
                    for module_item in values if isinstance(values,list) else []:
                        item_content=nested(module_item,'item','itemContent') or {}
                        raw=nested(item_content,'tweet_results','result')
                        unwrapped=raw.get('tweet') if isinstance(raw,dict) and raw.get('__typename')=='TweetPreviewDisplay' else unwrap(raw)
                        if isinstance(unwrapped,dict): inline[str(unwrapped.get('rest_id',''))]=raw
                        if isinstance(raw,dict) and raw.get('rest_id') is not None: referenced.add(str(raw.get('rest_id')))
                        # A wrapped item that fails to unwrap is still an item of the module.
                        if nested(raw,'tweet','rest_id') is not None: referenced.add(str(nested(raw,'tweet','rest_id')))
                        if isinstance(unwrapped,dict) and unwrapped.get('rest_id') is not None: referenced.add(str(unwrapped.get('rest_id')))
                        item_entry_id=str(module_item.get('entryId','')) if isinstance(module_item,dict) else ''
                        match=re.search(r'-tweet-([1-9][0-9]{0,24})$',item_entry_id)
                        if match: referenced.add(match[1])
                        if match and deleted_tombstone_exclusion(item_content,match[1]) is not None:
                            inline_deleted.add(match[1])
                    required=[identifier for identifier in dict.fromkeys(identifiers) if identifier not in inline_deleted and not candidate_outside_window(inline.get(identifier),identifier,user_id,lower,upper) and not (identifier not in inline and snowflake_outside_window(identifier,lower,upper))]
                    if not required: continue
                    # notInline (PM #102 skip): candidates a module without a focal tweet names but carries no item for at
                    # all, in a module that does carry a non-empty item list. Without such a list nothing is known to be
                    # missing. Only these can ever be passed over by the empty-result skip; nothing else reads this key.
                    listed=focal is None and isinstance(values,list) and len(values)>0
                    output['resolutions'].append({'entryId':entry_id,'identifiers':required,'notInline':[identifier for identifier in required if identifier not in referenced] if listed else []})
                    _trace_quarantine(trace,'module_unfocused','unknown_conversation_module',entry_index,output['resolutions'][-1],entry_type,module=(content,metadata,values))
                else: _trace_quarantine(trace,'module_unrecognized','unknown_conversation_module',entry_index,None,entry_type,module=(content,metadata,values))
                record_diagnostic('conversation_module_quarantined',{**conversation_module_shape(username,content,metadata,values),'site':'module_shape'})
                output['quarantined']+=1; output['reason']='unknown_conversation_module'; continue
            selection='focal'
            for module_item in values:
                item_content=nested(module_item,'item','itemContent') or {}
                result=nested(item_content,'tweet_results','result'); unwrapped=unwrap(result)
                identifier=str(unwrapped.get('rest_id',''))
                if identifier: parents[identifier]=unwrapped
                if identifier==focal: candidates.append((result,item_content))
            if len(candidates)!=1:
                if not candidates:
                    output['resolutions'].append({'entryId':entry_id,'identifiers':[focal],'requireAuthor':True})
                    _trace_quarantine(trace,'module_focal_missing','unknown_conversation_module',entry_index,output['resolutions'][-1],entry_type,module=(content,metadata,values))
                else: _trace_quarantine(trace,'module_focal_multiple','unknown_conversation_module',entry_index,None,entry_type,module=(content,metadata,values))
                record_diagnostic('conversation_module_quarantined',{**conversation_module_shape(username,content,metadata,values),'site':'focal_match','focalCandidates':len(candidates)})
                output['quarantined']+=1; output['reason']='unknown_conversation_module'; continue
        else: output['quarantined']+=1; output['reason']='unparsed_entry'; _trace_quarantine(trace,'entry_type_unknown','unparsed_entry',entry_index,entry_type=entry_type); continue
        for result, item_content in candidates:
            raw_result=result
            result=unwrap(result)
            if not result:
                match=re.fullmatch(r'tweet-([1-9][0-9]{0,24})',entry_id)
                if match and entry_type=='TimelineTimelineItem':
                    if deleted_tombstone_exclusion(item_content,match[1]) is not None: continue
                    if candidate_outside_window(raw_result,match[1],user_id,lower,upper): continue
                    output['resolutions'].append({'entryId':entry_id,'identifiers':[match[1]]})
                    _trace_quarantine(trace,'standalone_result_unusable','unparsed_entry',entry_index,output['resolutions'][-1],entry_type,item_content,selection=selection)
                else: _trace_quarantine(trace,'focal_result_unusable' if selection=='focal' else 'standalone_entry_id_unmatched','unparsed_entry',entry_index,None,entry_type,item_content,selection=selection)
                output['quarantined']+=1; output['reason']='unparsed_entry'; continue
            legacy=result.get('legacy') or {}
            if legacy.get('retweeted_status_result') or result.get('retweeted_status_result') or legacy.get('retweeted_status_id_str'):
                continue  # Native repost event semantics are outside this reader's coverage.
            try: feed=tweet_feed(result,parents)
            except ValueError as error:
                output['quarantined']+=1
                profile=nested(result,'core','user_results','result')
                if (str(error)=='protected_account' and tweet_author(result)
                        and matches_profile(profile,username,user_id,require_identity=True)
                        and legacy.get('user_id_str',str(user_id))==str(user_id)):
                    output['reason']=output['reason'] or 'protected_account'
                    _trace_quarantine(trace,'feed_invalid','protected_account',entry_index,None,entry_type,item_content,error=error,selection=selection)
                else:
                    output['reason']='unparsed_entry'
                    _trace_quarantine(trace,'feed_invalid','unparsed_entry',entry_index,None,entry_type,item_content,error=error,selection=selection)
                continue
            if feed['userId']!=str(user_id) or feed['username'].lower()!=username.lower():
                output['quarantined']+=1; output['reason']='author_mismatch'; _trace_quarantine(trace,'feed_author_mismatch','author_mismatch',entry_index,None,entry_type,item_content,selection=selection); continue
            pinned=pin_instruction or nested(item_content,'socialContext','contextType')=='Pin'
            timestamp=instant(feed['createdAt'])
            if timestamp < lower:
                if not pinned and entry_type=='TimelineTimelineItem': output['boundary']=True
                continue
            if timestamp > upper: continue
            output['tweets'].append({'account':{'username':username,'userId':str(user_id)},'feedItem':feed,
              'evidence':{'entryId':entry_id,'entryType':entry_type,'selection':selection,'tweetId':feed['id'],'userId':str(user_id),'pinned':pinned}})
    output['terminated']=terminated
    output['complete'] = output['quarantined']==0 and (output['boundary'] or terminated)
    if not output['complete'] and output['reason'] is None and not cursor_seen: output['reason']='timeline_structure_unrecognized'
    return output

def subscriber_exclusion(result,identifier):
    # Called only for the exact requested standalone canonical entry. A preview
    # remains incomplete unless X explicitly offers this author's subscription.
    if not isinstance(result,dict) or result.get('__typename')!='TweetPreviewDisplay': return None
    tweet=result.get('tweet'); author=tweet_author(tweet) if isinstance(tweet,dict) else None
    if author is None or tweet.get('rest_id')!=identifier or not IDENTIFIER.fullmatch(identifier): return None
    cta=result.get('cta')
    if not isinstance(cta,dict) or cta.get('title')!='Subscribe to unlock': return None
    url=nested(cta,'url','url')
    if not isinstance(url,str): return None
    try:
        target=urlparse(url)
        if target.scheme!='https' or target.hostname!='x.com' or target.port is not None or target.username or target.password or target.query or target.fragment: return None
        if target.path.lower()!='/'+author['username'].lower()+'/superfollows/subscribe': return None
        created=email.utils.parsedate_to_datetime(tweet.get('created_at'))
        if created.tzinfo is None: return None
    except (TypeError,ValueError,OverflowError): return None
    return {'_excluded':'subscriber_content_excluded','id':identifier,'userId':author['userId'],'username':author['username'],
            'createdAt':created.astimezone(timezone.utc).isoformat(timespec='seconds').replace('+00:00','Z')}

DELETED_TOMBSTONE_PHRASES = (
    'this post was deleted by the post author',
    'this tweet was deleted by the tweet author',
)

def deleted_tombstone_exclusion(item_content,identifier):
    # Called only for an exact matched entry ID. Never infer deletion from empty
    # responses, generic unavailability, protected-account tombstones, or untyped nodes.
    if not isinstance(item_content,dict) or not IDENTIFIER.fullmatch(identifier): return None
    text=None
    item_type=item_content.get('itemType') or item_content.get('__typename')
    if item_type=='TimelineTombstone':
        text=nested(item_content,'tombstoneInfo','richText','text') or nested(item_content,'tombstoneInfo','text')
    else:
        raw=nested(item_content,'tweet_results','result')
        if isinstance(raw,dict) and raw.get('__typename')=='TweetTombstone':
            tombstone=raw.get('tombstone')
            if isinstance(tombstone,dict):
                text=nested(tombstone,'text','text') or nested(tombstone,'richText','text')
                if text is None and isinstance(tombstone.get('text'),str): text=tombstone.get('text')
    if not isinstance(text,str): return None
    normalized=' '.join(text.lower().split())
    if not any(phrase in normalized for phrase in DELETED_TOMBSTONE_PHRASES): return None
    return {'_excluded':'deleted_tweet','id':identifier}

def record_subscriber_exclusions(output,identifiers):
    output['subscriberExcludedTweetIds']=list(dict.fromkeys([*output.get('subscriberExcludedTweetIds',[]),*identifiers]))
    output['subscriberContentExcluded']=len(output['subscriberExcludedTweetIds'])

def canonical_tweet(body,identifier):
    instructions=nested(body,'data','threaded_conversation_with_injections_v2','instructions')
    if not isinstance(instructions,list): raise ValueError('canonical_structure_unrecognized')
    results=[]; parents={}
    for instruction in instructions:
        if not isinstance(instruction,dict) or instruction.get('type') not in ('TimelineAddEntries','TimelineReplaceEntry'): continue
        entries=instruction.get('entries') if instruction.get('type')=='TimelineAddEntries' else [instruction.get('entry')]
        if not isinstance(entries,list): continue
        for entry in entries:
            if not isinstance(entry,dict) or nested(entry,'content','entryType')!='TimelineTimelineItem': continue
            item_content=nested(entry,'content','itemContent')
            raw=nested(item_content,'tweet_results','result')
            if entry.get('entryId')=='tweet-'+identifier:
                excluded=subscriber_exclusion(raw,identifier) or deleted_tombstone_exclusion(item_content,identifier)
                if excluded is not None: results.append(excluded); continue
            result=unwrap(raw)
            tweet_id=str(result.get('rest_id',''))
            if tweet_id: parents[tweet_id]=result
            if entry.get('entryId')=='tweet-'+identifier and tweet_id==identifier: results.append(result)
    if len(results)!=1: raise ValueError('canonical_focal_unconfirmed')
    result=results[0]; legacy=result.get('legacy') or {}
    if result.get('_excluded') in ('subscriber_content_excluded','deleted_tweet'): return result
    if result.get('retweeted_status_result') or legacy.get('retweeted_status_result') or legacy.get('retweeted_status_id_str'): return None
    return tweet_feed(result,parents)

def canonical_failure_shape(body,identifier,error):
    # Why a TweetDetail lookup could not confirm the requested tweet. Records X's
    # tombstone boilerplate (capped), never tweet text, other IDs or URLs.
    shape={'error':str(error)[:40],'exactEntry':False,'itemType':None,'resultType':None,'tombstoneText':None,'entryCount':0}
    instructions=nested(body,'data','threaded_conversation_with_injections_v2','instructions')
    for instruction in instructions if isinstance(instructions,list) else []:
        entries=instruction.get('entries') if isinstance(instruction,dict) and instruction.get('type')=='TimelineAddEntries' else [instruction.get('entry')] if isinstance(instruction,dict) else []
        for entry in entries if isinstance(entries,list) else []:
            if not isinstance(entry,dict): continue
            shape['entryCount']+=1
            if entry.get('entryId')!='tweet-'+identifier: continue
            shape['exactEntry']=True
            item_content=nested(entry,'content','itemContent') or {}
            shape['itemType']=str(item_content.get('itemType') or item_content.get('__typename'))[:40]
            raw=nested(item_content,'tweet_results','result')
            shape['resultType']=str(raw.get('__typename'))[:40] if isinstance(raw,dict) else None
            text=nested(item_content,'tombstoneInfo','richText','text') or nested(item_content,'tombstoneInfo','text')
            if text is None and isinstance(raw,dict) and isinstance(raw.get('tombstone'),dict):
                tombstone=raw['tombstone']; text=nested(tombstone,'text','text') or nested(tombstone,'richText','text') or (tombstone.get('text') if isinstance(tombstone.get('text'),str) else None)
            shape['tombstoneText']=' '.join(text.split())[:100] if isinstance(text,str) else None
    return shape

# PM #102 empty-result skip. X answers TweetDetail for one of @kawzinvests's conversation-module candidates with the
# exact entry whose tweet_results is an empty object: no result, no tombstone, no recorded DELETE. Only that exact
# shape, for a candidate the module names but carries no item for, can ever be passed over, and only after it was the
# shape in EMPTY_SKIP_ROUNDS consecutive counted rounds. The decision is made once a whole round has been seen and
# takes effect from the next round. It is never a deletion: nothing is emitted, the post is only not waited for.
EMPTY_SKIP_FILE='owned-reader-empty-skips.json'
EMPTY_SKIP_REASON='detail_result_missing'
EMPTY_SKIP_ROUNDS=3
# A round counts only if its fresh observations of the shape are at most this many posts from at most this many
# authors. One author's conversation can hold two such posts; two authors at once looks like an X change.
EMPTY_SKIP_ROUND_MAX_POSTS=2
EMPTY_SKIP_ROUND_MAX_AUTHORS=1
EMPTY_SKIP_MAX_RECORDS=200
EMPTY_SKIP_MAX_BYTES=128_000
# A skipped post unseen this long is far outside any scan window (48 hours at most) and can never be required again.
EMPTY_SKIP_EXPIRE_SECONDS=7*24*3600
EMPTY_SKIP_RECORD_KEYS=frozenset({'tweetId','username','firstSeenAt','lastSeenAt','count','status','reason','skippedAt','skippedRounds'})
EMPTY_SKIP_DIAGNOSTIC_KIND='empty_result_skip'

def empty_result_shape(body,identifier,error):
    """True only for: exactly one entry tweet-<id>, a TimelineTimelineItem TimelineTweet, no tombstone, and a
    tweet_results object without a result key. Every other failure (entry missing, tweet_results missing or not an
    object, an unparsable or unknown result, a tombstone) is something else."""
    if str(error)!='canonical_focal_unconfirmed' or not IDENTIFIER.fullmatch(str(identifier)): return False
    instructions=nested(body,'data','threaded_conversation_with_injections_v2','instructions')
    if not isinstance(instructions,list): return False
    matches=[]
    for instruction in instructions:
        # Exactly the instructions canonical_tweet reads; any other type is not this shape.
        if not isinstance(instruction,dict) or instruction.get('type') not in ('TimelineAddEntries','TimelineReplaceEntry'): continue
        entries=instruction.get('entries') if instruction.get('type')=='TimelineAddEntries' else [instruction.get('entry')]
        for entry in entries if isinstance(entries,list) else []:
            if isinstance(entry,dict) and entry.get('entryId')=='tweet-'+identifier: matches.append(entry)
    if len(matches)!=1: return False
    content=matches[0].get('content')
    if not isinstance(content,dict) or content.get('entryType')!='TimelineTimelineItem': return False
    item_content=content.get('itemContent')
    if not isinstance(item_content,dict): return False
    # itemType and __typename may each be absent, but neither may say anything other than TimelineTweet.
    types=(item_content.get('itemType'),item_content.get('__typename'))
    if 'TimelineTweet' not in types or any(value not in (None,'TimelineTweet') for value in types): return False
    if 'tombstoneInfo' in item_content: return False
    # Only an empty object (or one carrying just its __typename): a renamed or extra key is something else.
    tweet_results=item_content.get('tweet_results')
    return isinstance(tweet_results,dict) and set(tweet_results)<={'__typename'}

def _skip_iso(value):
    if not isinstance(value,str): return False
    try: instant(value); return True
    except ValueError: return False

class EmptyResultSkips:
    """Skip records for the empty-result shape, in a private 0600 JSON file next to the cooldown file. A missing file
    is an empty store. A file that cannot be read or does not validate disables the whole feature for the round: no
    skip is applied, nothing is counted and the file is left untouched, so every author reports exactly as before.
    Records are kept per (post ID, author): one author's count, clear or skip never touches another author's record."""
    def __init__(self,path):
        self.path=Path(path); self.records={}; self.usable=False; self.error=None
        self.exact={}; self.cleared=set(); self.released={}; self.closed=False
    @staticmethod
    def key(identifier,username): return (str(identifier),str(username).lower())
    @classmethod
    def load(cls,path):
        store=cls(path)
        try:
            if not store.path.exists(): store.usable=True; return store
            if store.path.stat().st_size>EMPTY_SKIP_MAX_BYTES: raise ValueError('too_large')
            data=json.loads(store.path.read_text(encoding='utf-8'))
            if not isinstance(data,dict) or set(data)!={'version','records'} or type(data['version']) is not int or data['version']!=1: raise ValueError('invalid')
            if not isinstance(data['records'],list) or len(data['records'])>EMPTY_SKIP_MAX_RECORDS: raise ValueError('invalid')
            for record in data['records']:
                if not isinstance(record,dict) or set(record)!=EMPTY_SKIP_RECORD_KEYS: raise ValueError('invalid')
                if not isinstance(record['tweetId'],str) or not IDENTIFIER.fullmatch(record['tweetId']): raise ValueError('invalid')
                if not isinstance(record['username'],str) or not USERNAME.fullmatch(record['username']): raise ValueError('invalid')
                key=cls.key(record['tweetId'],record['username'])
                if key in store.records: raise ValueError('invalid')
                if not _skip_iso(record['firstSeenAt']) or not _skip_iso(record['lastSeenAt']) or record['reason']!=EMPTY_SKIP_REASON: raise ValueError('invalid')
                if type(record['count']) is not int or type(record['skippedRounds']) is not int or record['count']<1 or record['skippedRounds']<0: raise ValueError('invalid')
                if record['status']=='skipped':
                    if record['count']<EMPTY_SKIP_ROUNDS or not _skip_iso(record['skippedAt']): raise ValueError('invalid')
                elif record['status']!='counting' or record['count']>=EMPTY_SKIP_ROUNDS or record['skippedAt'] is not None or record['skippedRounds']: raise ValueError('invalid')
                store.records[key]=dict(record)
            store.usable=True
        except Exception as error:
            store.records={}; store.usable=False; store.error='store_too_large' if str(error)=='too_large' else 'store_unreadable'
            record_diagnostic(EMPTY_SKIP_DIAGNOSTIC_KIND,{'event':store.error})
        return store
    def skipped_for(self,identifier,username):
        record=self.records.get(self.key(identifier,username)) if self.usable else None
        return bool(record and record['status']=='skipped')
    def observe_exact(self,identifier,username):
        if self.usable and not self.closed: self.exact.setdefault(self.key(identifier,username),str(username))
    def observe_cleared(self,identifier,username):
        if self.usable and not self.closed: self.cleared.add(self.key(identifier,username))
    def note_released(self,identifier,username):
        if self.usable and not self.closed: self.released.setdefault(self.key(identifier,username),str(username))
    def close_round(self,completed,now=None):
        """Apply one round. completed=False (stopped, cut off, failed): nothing is counted or marked, clears still
        apply. Returns a small summary for tests; never raises."""
        if not self.usable or self.closed: return None
        self.closed=True
        summary={'completed':bool(completed),'cleared':0,'counted':0,'marked':0,'guard':False,'expired':0,'evicted':0,'dropped':0,'released':len(self.released)}
        try:
            now=now or iso_now(); now_ts=instant(now); changed=False
            for key in self.cleared:
                if self.records.pop(key,None) is not None: summary['cleared']+=1; changed=True
            for key in self.released:
                record=self.records.get(key)
                if record and record['status']=='skipped':
                    record['lastSeenAt']=now; record['skippedRounds']=min(record['skippedRounds']+1,1_000_000); changed=True
            for key,record in list(self.records.items()):
                if now_ts-instant(record['lastSeenAt'])>EMPTY_SKIP_EXPIRE_SECONDS:
                    del self.records[key]; summary['expired']+=1; changed=True
            # The guard counts distinct posts and distinct authors among this round's fresh observations, as before.
            fresh={key:username for key,username in self.exact.items() if key not in self.cleared}
            posts={identifier for identifier,_ in fresh}; authors={author for _,author in fresh}
            if completed and fresh:
                if len(posts)>EMPTY_SKIP_ROUND_MAX_POSTS or len(authors)>EMPTY_SKIP_ROUND_MAX_AUTHORS:
                    summary['guard']=True
                else:
                    for key,username in fresh.items():
                        record=self.records.get(key)
                        if record is None:
                            if len(self.records)>=EMPTY_SKIP_MAX_RECORDS:
                                # Only a counting record that was not seen this round may make room; a skip never does.
                                counting=[other for other,value in self.records.items() if value['status']=='counting' and other not in fresh]
                                if not counting: summary['dropped']+=1; continue
                                del self.records[min(counting,key=lambda other:(self.records[other]['lastSeenAt'],other))]; summary['evicted']+=1
                            record=self.records[key]={'tweetId':key[0],'username':username,'firstSeenAt':now,'lastSeenAt':now,
                                'count':0,'status':'counting','reason':EMPTY_SKIP_REASON,'skippedAt':None,'skippedRounds':0}
                        record['lastSeenAt']=now
                        if record['status']=='counting':
                            record['count']+=1; summary['counted']+=1
                            if record['count']>=EMPTY_SKIP_ROUNDS:
                                record['status']='skipped'; record['skippedAt']=now; summary['marked']+=1
                        changed=True
            if changed: self.save()
            if summary['guard'] or summary['marked'] or summary['expired'] or summary['evicted'] or summary['dropped'] or summary['cleared']:
                record_diagnostic(EMPTY_SKIP_DIAGNOSTIC_KIND,{'event':'round','posts':min(len(posts),100),'authors':min(len(authors),100),
                    **{key:min(summary[key],100) for key in ('completed','guard','counted','marked','cleared','expired','evicted','dropped')},
                    'records':len(self.records),'skipped':sum(1 for value in self.records.values() if value['status']=='skipped')})
        except Exception:
            summary['error']=True
            record_diagnostic(EMPTY_SKIP_DIAGNOSTIC_KIND,{'event':'store_update_failed'})
        return summary
    def save(self):
        records=sorted(self.records.values(),key=lambda value:(value['firstSeenAt'],value['tweetId'],value['username'].lower()))
        text=json.dumps({'version':1,'records':records},separators=(',',':'),sort_keys=True)+'\n'
        if len(text.encode('utf-8'))>EMPTY_SKIP_MAX_BYTES: raise ValueError('too_large')
        self.path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
        descriptor,temporary=tempfile.mkstemp(prefix='.'+self.path.name+'.',suffix='.tmp',dir=str(self.path.parent))
        try:
            try:
                os.fchmod(descriptor,0o600)
                handle=os.fdopen(descriptor,'w',encoding='utf-8')
            except BaseException:
                os.close(descriptor); raise
            with handle:
                handle.write(text); handle.flush(); os.fsync(handle.fileno())
            os.replace(temporary,self.path)
        except BaseException:
            try: os.unlink(temporary)
            except OSError: pass
            raise

async def resolve_timeline_page(page,account,fetch_detail,cache,report=None,skips=None):
    # report (PM #102, optional): per-group outcome notes for the diagnostics only; never read back here.
    # skips (PM #102 empty-result skip, optional): owned authors' posts and replies only.
    for group in page['resolutions']:
        events=[]; confirmed=True
        note=_detail_note(report,group); recorded=None
        # Only a module candidate without any item of its own, in a group that does not require the author.
        eligible=set(group.get('notInline') or ()) if skips is not None and not group.get('requireAuthor') else set()
        for identifier in group['identifiers']:
            if identifier not in cache and identifier in eligible and skips.skipped_for(identifier,account['username']):
                # Marked in an earlier complete round: no TweetDetail request is spent on it here. Nothing goes into the
                # shared cache, so any group of this round that cannot skip it (same page, a later page, or replies)
                # still asks TweetDetail, and content that is back is ingested and ends the record.
                skips.note_released(identifier,account['username']); _detail_tag(note,'excluded_empty_result'); continue
            if identifier not in cache:
                body=None
                if note is not None: note['lookups']+=1
                try:
                    body=await fetch_detail(identifier)
                    cache[identifier]=canonical_tweet(body,identifier)
                    if skips is not None: skips.observe_cleared(identifier,account['username'])
                except ValueError as error:
                    shape=canonical_failure_shape(body,identifier,error)
                    deleted=set(account.get('deletedTweetIds') or ())
                    # X sometimes answers TweetDetail for a deleted post with the exact entry and an
                    # empty result, without a tombstone. That alone is never proof of deletion; accept
                    # it only when our own pipeline recorded a DELETE for this exact tweet by this author.
                    if (shape['exactEntry'] and shape['itemType']=='TimelineTweet' and shape['resultType'] is None
                            and shape['tombstoneText'] is None and identifier in deleted):
                        cache[identifier]={'_excluded':'deleted_tweet','id':identifier}
                        recorded=identifier
                        if skips is not None: skips.observe_cleared(identifier,account['username'])
                        record_diagnostic('deleted_by_recorded_evidence',{'username':str(account.get('username'))[:32],'requireAuthor':bool(group.get('requireAuthor')),**shape})
                    else:
                        cache[identifier]=False
                        if skips is not None:
                            if identifier in eligible and identifier not in deleted and empty_result_shape(body,identifier,error): skips.observe_exact(identifier,account['username'])
                            else: skips.observe_cleared(identifier,account['username'])
                        if note is not None:
                            try: note['failures'].append(_detail_failure_digest(body,identifier,error,identifier in deleted))
                            except Exception: pass
                        record_diagnostic('canonical_unresolved',{'username':str(account.get('username'))[:32],'requireAuthor':bool(group.get('requireAuthor')),**shape})
            elif note is not None: note['cacheHits']+=1
            feed=cache[identifier]
            if feed is False or (feed is None and group.get('requireAuthor')): confirmed=False; _detail_tag(note,'unconfirmed' if feed is False else 'no_feed'); continue
            if feed is None: _detail_tag(note,'no_feed'); continue
            if feed.get('_excluded')=='deleted_tweet': _detail_tag(note,'excluded_recorded_delete' if recorded==identifier else 'excluded_deleted'); continue
            if feed['userId']!=str(account['userId']) or feed['username'].lower()!=account['username'].lower():
                if group.get('requireAuthor'): confirmed=False
                _detail_tag(note,'feed_other_author')
                continue
            timestamp=instant(feed['createdAt'])
            if not instant(account['fromAt'])<=timestamp<=instant(account['throughAt']): _detail_tag(note,'feed_outside_window'); continue
            if feed.get('_excluded')=='subscriber_content_excluded':
                _detail_tag(note,'excluded_subscriber')
                if identifier not in page['subscriberExcludedTweetIds']: page['subscriberExcludedTweetIds'].append(identifier)
                continue
            _detail_tag(note,'feed_in_window')
            events.append({'account':{'username':account['username'],'userId':str(account['userId'])},'feedItem':feed,
              'evidence':{'entryId':'tweet-'+identifier,'entryType':'TimelineTimelineItem','selection':'focal','tweetId':identifier,'userId':str(account['userId']),'pinned':False,'requestKind':'TweetDetail','requestedTweetId':identifier,'sourceEntryId':group['entryId']}})
        page['tweets'].extend(events)
        if confirmed: page['quarantined']-=1
        if note is not None: note['confirmed']=confirmed; note['done']=True
    if page['quarantined']==0:
        page['reason']=None; page['complete']=page['boundary'] or page['terminated']
    return page

async def scan_account(fetch_page, account, max_pages=5, on_tweet=None,fetch_detail=None,detail_cache=None,timeline=None,skips=None):
    output={**account,'complete':False,'pages':0,'accepted':0,'quarantined':0,'reason':None,'checkedAt':iso_now(),'tweets':[],'subscriberContentExcluded':0,'subscriberExcludedTweetIds':[]}
    if detail_cache is None: detail_cache={}
    current=None; cursors=set(); ids=set(); incomplete_reason=None
    def consume(events):
        for event in events:
            identifier=event['feedItem']['id']
            # Normal content for this post, from the timeline or TweetDetail, ends any empty-result skip record.
            if skips is not None: skips.observe_cleared(identifier,account['username'])
            if identifier in ids: continue
            ids.add(identifier); output['accepted']+=1; output['tweets'].append(event)
            if on_tweet: on_tweet(event)
    for _ in range(max_pages):
        try:
            body=await fetch_page(current)
        except ReaderStop as stopped:
            stopped.account_result=output; output['reason']=stopped.reason; output['checkedAt']=iso_now(); raise
        output['pages']+=1
        # PM #102 diagnostics (only with a sink): trace/report are side notes, the page itself is unchanged.
        trace={'groups':[],'entries':0} if DIAGNOSTIC_SINK is not None else None
        report={} if trace is not None else None; writes_before=_DIAGNOSTIC_WRITES[0]
        page=parse_timeline_page(body,account['username'],account['userId'],account['fromAt'],account['throughAt'],trace)
        quarantined_before=page['quarantined']
        unavailable=page.get('unavailableReason')
        if page['reason']=='protected_account' and account.get('purpose')!='audit':
            unavailable='protected'
        if unavailable and not incomplete_reason and not ids and not page['tweets']:
            output.update(reason='account_unavailable',unavailableReason=unavailable)
            break
        if page.get('unavailableReason'):
            # Conflicting pages cannot erase already observed posts or an earlier parse failure.
            output['reason']=incomplete_reason or 'unparsed_entry'
            break
        consume(page['tweets'])
        if fetch_detail and page['resolutions']:
            try: page=await resolve_timeline_page(page,account,fetch_detail,detail_cache,report,skips)
            except ReaderStop as stopped:
                _emit_group_records(trace,report,page,quarantined_before,output['pages'],timeline,account.get('purpose'),writes_before,interrupted=True)
                record_subscriber_exclusions(output,page['subscriberExcludedTweetIds'])
                output['quarantined']+=page['quarantined']; output['reason']=stopped.reason; output['checkedAt']=iso_now(); stopped.account_result=output; raise
        _emit_group_records(trace,report,page,quarantined_before,output['pages'],timeline,account.get('purpose'),writes_before)
        record_subscriber_exclusions(output,page['subscriberExcludedTweetIds'])
        output['quarantined']+=page['quarantined']
        if page['quarantined'] or page['reason']: incomplete_reason=incomplete_reason or page['reason']
        consume(page['tweets'])
        if page['boundary'] or page['complete']:
            output['complete']=page['complete'] and incomplete_reason is None
            output['reason']=None if output['complete'] else incomplete_reason or page['reason']; break
        following=page['cursor']
        if following is None: output['reason']=incomplete_reason or 'timeline_structure_unrecognized'; break
        if following in cursors: output['reason']=incomplete_reason or 'cursor_stalled'; break
        cursors.add(following); current=following
    else: output['reason']=incomplete_reason or 'page_limit_reached'
    output['checkedAt']=iso_now()
    return output

async def scan_coverage(fetch_page,account,max_pages=5,on_tweet=None,fetch_detail=None):
    seen=set(); detail_cache={}
    def emit(event):
        identifier=event['feedItem']['id']
        if identifier not in seen:
            seen.add(identifier)
            if on_tweet: on_tweet(event)
    async def posts(cursor): return await fetch_page('posts',cursor)
    main=await scan_account(posts,account,max_pages,emit,fetch_detail,detail_cache,timeline='posts')
    main.update({'coverageKind':'posts-and-quotes','replyCoverageComplete':False,'replyReason':'reply_page_budget_unavailable','replyQuarantined':0})
    remaining=max_pages-main['pages']
    if remaining and main['reason']!='account_unavailable':
        async def replies(cursor): return await fetch_page('replies',cursor)
        try: reply=await scan_account(replies,account,remaining,emit,fetch_detail,detail_cache,timeline='replies')
        except ReaderStop as stopped:
            partial=stopped.account_result or {}
            record_subscriber_exclusions(main,partial.get('subscriberExcludedTweetIds',[]))
            main['pages']+=partial.get('pages',0); main['accepted']=len(seen)
            main['replyQuarantined']=partial.get('quarantined',0); main['replyReason']=stopped.reason
            main['checkedAt']=iso_now(); stopped.account_result=main; raise
        main['pages']+=reply['pages']; main['replyQuarantined']=reply['quarantined']; main['accepted']=len(seen)
        record_subscriber_exclusions(main,reply['subscriberExcludedTweetIds'])
        main['replyCoverageComplete']=reply['complete']; main['replyReason']=reply['reason']; main['checkedAt']=reply['checkedAt']
    return main

async def scan_cycle(accounts,resolve_account,fetch_timeline,max_pages=5,on_tweet=None,on_complete=None,fetch_detail=None,audit_scope=nullcontext,failover_scope=nullcontext,empty_skips=None):
    """Give a bounded audit turn after the first owned author, before replies.
    empty_skips (PM #102, optional EmptyResultSkips): applies to owned authors' posts and replies only. The round is
    closed once those are done: counted only when none of them was stopped or cut off."""
    contexts=[]; seen=set(); stopped_reason=None; owned_done=False
    def emit(event):
        key=(event['account']['username'].lower(),event['feedItem']['id'])
        if key not in seen:
            seen.add(key)
            if on_tweet: on_tweet(event)
    def skipped(account):
        return {**account,'complete':False,'pages':0,'accepted':0,'quarantined':0,
                'reason':account['_skip_reason'],'checkedAt':iso_now(),'tweets':[]}
    def shape(result):
        result.setdefault('coverageKind','posts-and-quotes')
        result.setdefault('replyCoverageComplete',False)
        result.setdefault('replyReason','reply_page_budget_unavailable')
        result.setdefault('replyQuarantined',0)
        record_subscriber_exclusions(result,[])
        return result
    try:
        owned=[account for account in accounts if account.get('purpose') not in TASK_PURPOSES]
        audits=[account for account in accounts if account.get('purpose')=='audit']
        for requested in [*owned[:1],*audits,*owned[1:]]:
            account=dict(requested)
            cache={}
            async def detail(identifier): return await fetch_detail(account,identifier)
            async def posts(cursor): return await fetch_timeline(account,'posts',cursor)
            try:
                with audit_scope() if requested.get('purpose')=='audit' else nullcontext():
                    account=await resolve_account(account)
                    if account.get('_skip_reason'):
                        result=skipped(account)
                    else:
                        result=await scan_account(posts,account,max_pages,emit,detail if fetch_detail else None,cache,timeline='posts',
                            skips=empty_skips if requested.get('purpose') not in TASK_PURPOSES else None)
            except ReaderStop as stopped:
                if stopped.account_result is not None:
                    contexts.append({'account':account,'cache':cache,'result':shape(stopped.account_result)})
                if stopped.reason!='audit_request_budget_reached':
                    raise
                continue
            contexts.append({'account':account,'cache':cache,'result':shape(result)})
        for context in contexts:
            account,result,cache=context['account'],context['result'],context['cache']
            remaining=max_pages-result['pages']
            if not remaining or result['reason']=='account_unavailable' or account.get('_skip_reason') or account.get('purpose')=='audit': continue
            async def detail(identifier): return await fetch_detail(account,identifier)
            async def replies(cursor): return await fetch_timeline(account,'replies',cursor)
            try: reply=await scan_account(replies,account,remaining,emit,detail if fetch_detail else None,cache,timeline='replies',
                    skips=empty_skips if account.get('purpose') not in TASK_PURPOSES else None)
            except ReaderStop as stopped:
                partial=stopped.account_result or {}
                record_subscriber_exclusions(result,partial.get('subscriberExcludedTweetIds',[]))
                result['pages']+=partial.get('pages',0); result['replyQuarantined']=partial.get('quarantined',0)
                result['replyReason']=stopped.reason; result['checkedAt']=iso_now(); raise
            result['pages']+=reply['pages']; result['replyQuarantined']=reply['quarantined']
            record_subscriber_exclusions(result,reply['subscriberExcludedTweetIds'])
            result['replyCoverageComplete']=reply['complete']; result['replyReason']=reply['reason']; result['checkedAt']=reply['checkedAt']
        owned_done=True
    except ReaderStop as stopped:
        stopped_reason=stopped.reason; raise
    except asyncio.CancelledError:
        stopped_reason='cycle_deadline_reached'; raise
    finally:
        if empty_skips is not None:
            try: empty_skips.close_round(owned_done)
            except Exception: pass
        for context in contexts:
            result=context['result']; username=context['account']['username'].lower()
            result['accepted']=sum(name==username for name,_ in seen)
            if stopped_reason and not result['replyCoverageComplete'] and result['replyReason']=='reply_page_budget_unavailable': result['replyReason']=stopped_reason
            if on_complete: on_complete(result)
    # Takeover only spends what remains after ordinary posts AND replies.
    with failover_scope():
        for requested in [a for a in accounts if a.get('purpose')=='failover'][:4]:
            account=dict(requested)
            async def detail(identifier): return await fetch_detail(account,identifier)
            async def posts(cursor): return await fetch_timeline(account,'posts',cursor)
            try:
                account=await resolve_account(account)
                if account.get('_skip_reason'):
                    result=skipped(account)
                else:
                    result=await scan_account(posts,account,min(max_pages,2),emit,detail if fetch_detail else None,{},timeline='posts')
            except ReaderStop as stopped:
                if stopped.account_result is not None and on_complete: on_complete(shape(stopped.account_result))
                if stopped.reason=='failover_request_budget_reached': break
                raise
            if on_complete: on_complete(shape(result))
    # Optional rechecks cannot displace normal posts, replies or failover.
    for requested in (a for a in accounts if a.get('purpose')=='retry'):
        account=await resolve_account(dict(requested))
        if account.get('_skip_reason'):
            result=skipped(account)
        else:
            async def retry_page(kind,cursor): return await fetch_timeline(account,kind,cursor)
            async def retry_detail(identifier): return await fetch_detail(account,identifier)
            try:
                result=await scan_coverage(retry_page,account,max_pages,emit,retry_detail if fetch_detail else None)
            except ReaderStop as stopped:
                if stopped.account_result and stopped.account_result.get('pages') and on_complete:
                    on_complete(shape(stopped.account_result))
                raise
        if on_complete: on_complete(shape(result))
    # PM #98 cover: only what is left after posts, replies, audit, failover and retries; posts only,
    # at most 2 pages each. Running out of budget here ends the round like any budget stop; these
    # authors never count as required owned authors, so it is never a pause.
    for requested in (a for a in accounts if a.get('purpose')=='cover'):
        account=dict(requested)
        async def cover_detail(identifier): return await fetch_detail(account,identifier)
        async def cover_posts(cursor): return await fetch_timeline(account,'posts',cursor)
        try:
            account=await resolve_account(account)
            if account.get('_skip_reason'):
                result=skipped(account)
            else:
                result=await scan_account(cover_posts,account,min(max_pages,2),emit,cover_detail if fetch_detail else None,{},timeline='posts')
        except ReaderStop as stopped:
            if stopped.account_result is not None and on_complete: on_complete(shape(stopped.account_result))
            raise
        if on_complete: on_complete(shape(result))
    return [context['result'] for context in contexts]

class ReaderStop(BaseException):
    """Bypass SDK retry/account-rotation catches, which catch Exception."""
    def __init__(self, reason, next_retry_at=None):
        self.reason=reason; self.next_retry_at=next_retry_at; self.account_result=None

def cooldown_state(path):
    path=Path(path)
    if not path.exists(): return None
    try:
        state=json.loads(path.read_text(encoding='utf-8'))
        if not isinstance(state,dict): raise ValueError('invalid_cooldown')
        reason=state.get('reason','session_cooldown')
        if reason not in {'session_cooldown','rate_limited','login_or_access_challenge','network_error_paused','unexpected_api_response','unexpected_redirect','unexpected_cross_origin_redirect','unexpected_request_destination','redirect_limit_reached','cooldown_write_failed'}: reason='invalid_cooldown'
        until=state.get('until')
        if until is None:
            if state.get('reason'): return {'reason':reason,'until':None}
            raise ValueError('invalid_cooldown')
        if type(until) not in (int,float) or not math.isfinite(until): raise ValueError('invalid_cooldown')
        if until>time.time(): return {'reason':reason,'until':until}
        return None
    except (OSError,ValueError,TypeError): return {'reason':'invalid_cooldown','until':None}

class RequestGate:
    def __init__(self,cooldown_path,max_requests=80,deadline_ms=180000,min_interval_ms=2000,allowed_origins=None):
        self.cooldown_path=Path(cooldown_path); self.max_requests=min(max_requests,80); self.deadline=time.monotonic()+min(deadline_ms,180000)/1000
        self.min_interval=max(min_interval_ms,2000)/1000; self.count=0; self.last=None; self.stopped=None; self.next_retry_at=None; self.lock=asyncio.Lock()
        self.scope_limit=None; self.scope_reason='audit_request_budget_reached'
        self.allowed_origins=allowed_origins or {('https',host,None) for host in ('x.com','www.x.com','api.x.com','twitter.com','api.twitter.com','abs.twimg.com','pbs.twimg.com')}
        state=cooldown_state(self.cooldown_path)
        if state:
            self.stopped=state['reason']; self.next_retry_at=self.to_iso(state['until'])
    @staticmethod
    def to_iso(value): return datetime.fromtimestamp(value,timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z') if value is not None else None
    PAUSE_DIAGNOSTIC_KEYS=('check','status','operation','codes','hasData')
    # PM #102 group records: no username/tombstone text; values were already reduced to enums/booleans/counts.
    GROUP_DIAGNOSTIC_KEYS=('timeline','purpose','page','pageEntries','pageReason','pageQuarantined','pageConfirmedGroups','pageGroups',
        'pageShapes','unattributed','interrupted','precedingRecords','pageRecordIndex','count','firstEntryIndex','source','groupReason',
        'selection','entryType','itemType','tweetResults','resultShape','resultType','innerType','displayType','hasFocal','itemsShape',
        'inlineCount','itemTypes','candidateCount','inlineCandidates','feedError','requireAuthor','requiredCount','detailPath','lookups',
        'cacheHits','outcomes','failures')
    # PM #102 empty-result skip: counts and fixed words only; post IDs and authors stay in the skip file.
    EMPTY_SKIP_DIAGNOSTIC_KEYS=('event','posts','authors','completed','guard','counted','marked','cleared','expired','evicted','dropped','records','skipped')
    STRUCTURE_DIAGNOSTIC_KEYS=('username','site','displayType','hasFocal','allTweetIdCount','itemCount','itemTypes','metadataKeys','focalCandidates','requireAuthor','error','exactEntry','itemType','resultType','tombstoneText','entryCount')
    def append_diagnostic(self,record):
        try:
            path=self.cooldown_path.with_name('owned-reader-pause-diagnostics.jsonl')
            if path.exists() and path.stat().st_size>256_000:
                kept=path.read_text(encoding='utf-8').splitlines()[-200:]
                path.write_text('\n'.join(kept)+'\n',encoding='utf-8')
            with path.open('a',encoding='utf-8') as handle: handle.write(json.dumps(record,separators=(',',':'))+'\n')
            path.chmod(0o600)
        except Exception: pass
    def record_pause(self,reason,until,detail):
        # Operator evidence for persisted pauses: which check tripped and what the
        # upstream returned. Never URLs, query values, bodies, messages or credentials.
        record={'at':self.to_iso(time.time()),'reason':reason,'until':self.to_iso(until)}
        if isinstance(detail,dict):
            record.update({key:detail[key] for key in self.PAUSE_DIAGNOSTIC_KEYS if key in detail})
        self.append_diagnostic(record)
    def record_structure(self,kind,detail):
        # Shape of timeline structures the parser quarantined (see conversation_module_shape).
        record={'at':self.to_iso(time.time()),'kind':str(kind)[:64]}
        keys=self.GROUP_DIAGNOSTIC_KEYS if kind==GROUP_DIAGNOSTIC_KIND else self.EMPTY_SKIP_DIAGNOSTIC_KEYS if kind==EMPTY_SKIP_DIAGNOSTIC_KIND else self.STRUCTURE_DIAGNOSTIC_KEYS
        if isinstance(detail,dict):
            record.update({key:detail[key] for key in keys if key in detail})
        self.append_diagnostic(record)
    def stop(self,reason,until=None,persist=True,detail=None):
        if self.stopped: raise ReaderStop(self.stopped,self.next_retry_at)
        if persist:
            previous=cooldown_state(self.cooldown_path)
            if previous:
                if previous['until'] is None: reason=previous['reason']; until=None
                elif until is not None: until=max(until,previous['until'])
            try:
                self.cooldown_path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
                temporary=self.cooldown_path.with_suffix(self.cooldown_path.suffix+'.tmp')
                temporary.write_text(json.dumps({'reason':reason,'until':until}),encoding='utf-8'); temporary.chmod(0o600); os.replace(temporary,self.cooldown_path)
            except OSError: reason='cooldown_write_failed'; until=None
            self.record_pause(reason,until,detail)
        self.stopped=reason; self.next_retry_at=self.to_iso(until); raise ReaderStop(reason,self.next_retry_at)
    def check(self):
        if self.stopped: raise ReaderStop(self.stopped,self.next_retry_at)
        if self.count>=self.max_requests: self.stop('request_budget_reached',time.time()+60,persist=False)
        if time.monotonic()>=self.deadline: self.stop('cycle_deadline_reached',time.time()+60,persist=False)
        if self.scope_limit is not None and self.count>=self.scope_limit:
            raise ReaderStop(self.scope_reason)
    @contextmanager
    def limit_requests(self,count,reason='audit_request_budget_reached'):
        previous=self.scope_limit; previous_reason=self.scope_reason
        self.scope_reason=reason
        self.scope_limit=self.count+count if previous is None else min(previous,self.count+count)
        try: yield
        finally: self.scope_limit=previous; self.scope_reason=previous_reason
    async def request(self,send,method,url,**kwargs):
        async with self.lock:
            for _ in range(5):
                self.check(); address=urlparse(str(url)); origin=(address.scheme,address.hostname,address.port)
                if origin not in self.allowed_origins or address.username or address.password: self.stop('unexpected_request_destination',time.time()+300)
                if address.path.lower().startswith(('/i/flow/','/account/access','/i/jf/onboarding','/login')): self.stop('login_or_access_challenge')
                delay=0 if self.last is None else self.min_interval-(time.monotonic()-self.last)
                if delay>0:
                    if time.monotonic()+delay>=self.deadline: self.stop('cycle_deadline_reached',time.time()+60,persist=False)
                    await asyncio.sleep(delay)
                self.check(); self.count+=1; self.last=time.monotonic(); kwargs['follow_redirects']=False
                kwargs['timeout']=min(float(kwargs.get('timeout') or 30),max(0.001,self.deadline-time.monotonic()))
                try: response=await send(method,url,**kwargs)
                except asyncio.CancelledError: raise
                except Exception: self.stop('network_error_paused',time.time()+300)
                status=response.status_code
                operation=re.sub(r'[^A-Za-z0-9_]','',address.path.rsplit('/',1)[-1])[:64] or None
                if status in (401,403): self.stop('login_or_access_challenge',detail={'check':'http_auth','status':status,'operation':operation})
                reset=response.headers.get('x-rate-limit-reset','0'); reset=int(reset) if str(reset).isdigit() else 0
                retry_after=response.headers.get('retry-after')
                if retry_after is not None:
                    try:
                        retry_time=time.time()+float(retry_after)
                        if not math.isfinite(retry_time): raise ValueError('invalid_retry_after')
                    except (TypeError,ValueError):
                        try: retry_time=email.utils.parsedate_to_datetime(retry_after).timestamp()
                        except (TypeError,ValueError,OverflowError): retry_time=0
                    reset=max(reset,retry_time)
                if status==429 or str(response.headers.get('x-rate-limit-remaining'))=='0': self.stop('rate_limited',max(reset,time.time()+60))
                if status in (301,302,303,307,308):
                    location=response.headers.get('location')
                    if not location: self.stop('unexpected_redirect',time.time()+300)
                    target_url=urljoin(str(url),location); target=urlparse(target_url)
                    if (target.scheme,target.hostname,target.port)!=origin: self.stop('unexpected_cross_origin_redirect',time.time()+300)
                    if target.path.lower().startswith(('/i/flow/','/account/access','/i/jf/onboarding','/login')): self.stop('login_or_access_challenge')
                    url=target_url; kwargs={key:value for key,value in kwargs.items() if key not in {'params','data','json','content','headers','cookies'}}
                    if status in (301,302,303): method='GET'
                    continue
                if status!=200: self.stop('unexpected_api_response',time.time()+300,detail={'check':'http_status','status':status,'operation':operation})
                if '/graphql/' in address.path:
                    try: body=response.json()
                    except Exception: self.stop('unexpected_api_response',time.time()+300,detail={'check':'invalid_json','status':status,'operation':operation})
                    if not isinstance(body,dict): self.stop('unexpected_api_response',time.time()+300,detail={'check':'body_not_object','status':status,'operation':operation})
                    errors=body.get('errors',[])
                    if not isinstance(errors,list) or any(not isinstance(error,dict) or type(error.get('code')) is not int for error in errors): self.stop('unexpected_api_response',time.time()+300,detail={'check':'errors_shape','status':status,'operation':operation,'hasData':isinstance(body.get('data'),dict)})
                    codes=[error['code'] for error in errors]
                    graphql_detail={'status':status,'operation':operation,'codes':codes[:10],'hasData':isinstance(body.get('data'),dict)}
                    if 88 in codes: self.stop('rate_limited',max(reset,time.time()+60),detail={'check':'graphql_rate_limit',**graphql_detail})
                    if any(code in (32,326) for code in codes): self.stop('login_or_access_challenge',detail={'check':'graphql_auth',**graphql_detail})
                    if codes and operation in ('UserByScreenName','UserTweets','UserTweetsAndReplies') and target_user_error(body):
                        return response
                    if codes or not isinstance(body.get('data'),dict): self.stop('unexpected_api_response',time.time()+300,detail={'check':'graphql_errors' if codes else 'graphql_no_data',**graphql_detail})
                return response
            self.stop('redirect_limit_reached',time.time()+300)

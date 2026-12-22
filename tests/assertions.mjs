// B-01 探针输出断言（把探针记录的 JSON 转成可判定的通过/失败检查）
// 判定口径来自 B-01 整改后的确认基线（归档输出）；不依赖随机 id、时间戳与耗时。

const arrEq = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
const has = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k);

export const validators = {
  'p-agent.mjs'(j, T) {
    const c1 = j.claim1 || {}, c2 = j.claim2 || {};
    T.eq('no_error', !!j.error ? j.error : undefined, undefined);
    T.ok('claim_ids', new Set([c1.id, c2.id]).size === 2 && c1.id !== c2.id);
    T.ok('claim_ids_expected', [c1.id, c2.id].sort().join(',') === 'at_probe_1,at_probe_2');
    T.eq('claim1_id', c1.id, 'at_probe_2');
    T.eq('claim1_redispatched', c1.redispatched, false);
    T.eq('claim2_id', c2.id, 'at_probe_1');
    T.eq('claim2_redispatched', c2.redispatched, true);
    T.eq('claim3_empty', j.claim3?.task, null);
    T.eq('submit_never_claimer_409', j.submit_by_never_claimer_on_claimed_task?.status, 409);
    T.eq('submit_old_claimer_409', j.submit_by_old_claimer_on_unclaimed_task?.status, 409);
    T.ok('rows_pending', (j.rows || []).length === 2 && j.rows.every(r => r.status === 'pending' && r.reviewer === null));
  },
  'p-backup.mjs'(j, T) {
    T.eq('no_error', j.restored_error, undefined);
    const c = j.completeness || {}, a = j.attachments || {};
    T.eq('no_missing_in_zip', c.missing_in_zip, []);
    T.ok('in_zip_required', c.in_zip_required && Object.values(c.in_zip_required).every(Boolean));
    T.ok('tables_included', (c.manifest_tables || []).length === 21 && arrEq(c.manifest_tables, c.db_business_tables));
    T.eq('row_counts_equal', c.row_counts_equal_for_present, true);
    T.ok('manifest_files_2', (a.manifest_files || []).length === 2 && a.manifest_files.some(f => f.kind === 'pdf_path' && /^pdfs\/.+\.pdf$/.test(f.path)) && a.manifest_files.some(f => f.kind === 'tex_path' && /^pdfs\/.+\.src$/.test(f.path)));
    T.ok('manifest_restore_text', typeof a.manifest_restore === 'string' && a.manifest_restore.includes('凭据已脱敏'));
    T.eq('zip_has_sqlite', a.zip_has_sqlite, true);
    T.eq('zip_has_import_script', a.zip_has_import_script, true);
    T.eq('zip_has_backups_dir', a.zip_has_backups_dir, false);
    T.ok('paths_under_pdfs', /pdfs[\\/].+\.pdf$/.test(a.actual_pdf_path_stored || '') && /pdfs[\\/].+\.src$/.test(a.actual_tex_path_stored || ''));
    T.eq('restored_papers', j.restored_reads?.papers_total, 2);
    T.eq('restored_ledger', j.restored_reads?.ledger_items, 13);
    T.eq('restored_briefed', j.restored_reads?.briefed, 1);
    T.ok('restored_files', (j.restored_reads?.papers_dir || []).filter(x => /\.(pdf|src)$/.test(x)).length === 2);
  },
  'p-core.mjs'(j, T) {
    T.eq('no_error', j.error, undefined);
    T.eq('health_ok', j.health?.ok, true);
    T.ok('21_business_tables', Array.isArray(j.tables_business) && j.tables_business.length === 21 && !j.tables_business.some(n => n.startsWith('papers_fts')));
    T.ok('settings_default', j.settings && j.settings['tracker.labs'] && j.settings['agent.budgetTokens'] === 60000 && j.settings['pipeline.shortCircuitTokens'] === 28000);
    T.eq('event_ledger_count', j.event_ledger_count, 13);
    T.eq('post_event_ledger', j.post_event_ledger, 200);
    T.eq('post_events', j.post_events, 200);
    T.ok('provider_key_hidden', j.provider?.has_key === true && !('api_key' in (j.provider || {})));
    T.eq('settings_masked_github', j.settings_masked?.['tracker.githubToken'], '******');
    T.eq('settings_masked_openalex', j.settings_masked?.['tracker.openalexKey'], '******');
    const zipOk = (j.zip_manifest_tables || []).length === 21 && j.zip_manifest_restore?.includes('凭据已脱敏')
      && arrEq(j.zip_provider_apikey_plain, ['__REDACTED__'])
      && (j.zip_settings_secret_rows || []).length === 2
      && j.zip_settings_secret_rows.every(x => x.endsWith('=__REDACTED__'))
      && j.zip_has_ghp === false && j.zip_has_oa === false && j.zip_has_sk === false;
    T.ok('backup_zip_redacted', zipOk);
    T.eq('models_chain_present', Array.isArray(j.models_api?.chainHigh) && Array.isArray(j.models_api?.chainLow), true);
  },
  'p-engine-fail.mjs'(j, T) {
    T.eq('no_error', j.error, undefined);
    T.eq('manual_status', j.manual_run?.status, 'waiting_agent');
    T.eq('manual_lane', j.manual_run?.lane, 'direct');
    T.eq('manual_mode', j.manual_run?.mode, 'model');
    T.eq('manual_block01', j.manual_run?.block01, 'waiting_agent');
    T.eq('manual_tasks_pending', j.manual_tasks_pending, 1);
    T.ok('manual_error_logged', (j.manual_events_err || []).some(x => x.includes('模型调用失败')));
    T.ok('manual_llm_failed', (j.manual_llm_calls || []).some(x => x.includes('block01|ok=0')));
    T.eq('tracker_status', j.tracker_run?.status, 'waiting_agent');
    T.eq('tracker_mode', j.tracker_run?.mode, 'model');
    T.eq('tracker_tasks_pending', j.tracker_tasks_pending, 1);
    T.eq('total_pending', j.total_pending_agent_tasks, 1);
  },
  'p-engine-skip.mjs'(j, T) {
    T.eq('skip_no_error', j.skip?.error, undefined);
    T.eq('retry_no_error', j.retry?.error, undefined);
    T.eq('before_skip_waiting', j.skip?.beforeSkip?.status, 'waiting_agent');
    T.eq('before_skip_current', j.skip?.beforeSkip?.current, 'block01');
    T.eq('skip_resp_block01', j.skip?.skipResp?.block01, 'skipped');
    T.eq('after_skip_status', j.skip?.afterSkip8s?.status, 'waiting_agent');
    T.eq('after_skip_current', j.skip?.afterSkip8s?.current, 'block02');
    T.eq('after_skip_block01', j.skip?.afterSkip8s?.block01, 'skipped');
    T.ok('after_skip_tasks', j.skip?.afterSkip8s?.tasks?.byNodeStatus?.['block01|cancelled'] === 1 && j.skip?.afterSkip8s?.tasks?.byNodeStatus?.['block02|pending'] === 1);
    T.eq('after_skip_rows', j.skip?.afterSkip_agentTaskRows, ['block01:cancelled', 'block02:pending']);
    T.eq('before_retry_waiting', j.retry?.beforeRetry?.status, 'waiting_agent');
    T.eq('retry_resp_current', j.retry?.retryResp?.current, 'block01');
    T.eq('after_retry_status', j.retry?.afterRetry8s?.status, 'waiting_agent');
    T.eq('after_retry_current', j.retry?.afterRetry8s?.current, 'block01');
    T.ok('after_retry_tasks', j.retry?.afterRetry8s?.tasks?.byNodeStatus?.['block01|pending'] === 1 && j.retry?.afterRetry8s?.tasks?.byNodeStatus?.['block01|cancelled'] === 1);
    T.eq('after_retry_rows', j.retry?.afterRetry_agentTaskRows, ['block01:cancelled', 'block01:pending']);
    T.ok('after_skip_node_statuses', String(j.skip?.afterSkip8s?.nodeStatuses || '').startsWith('ingest:done,structure:done,assets:done,map:done,block01:skipped,block02:waiting_agent'));
    T.ok('after_retry_node_statuses', String(j.retry?.afterRetry8s?.nodeStatuses || '').startsWith('ingest:done,structure:done,assets:done,map:done,block01:waiting_agent'));
  },
  'p-engine-slow.mjs'(j, T) {
    T.eq('no_error', j.error, undefined);
    T.eq('at_cancel_running', j.atCancel?.status, 'running');
    T.eq('at_cancel_block01', j.atCancel?.block01, 'running');
    T.eq('at_cancel_lane', j.atCancel?.lane, 'direct');
    T.eq('at_cancel_mode', j.atCancel?.mode, 'model');
    T.eq('cancel_status', j.cancelResp?.status, 'cancelled');
    T.eq('after_status', j.after5s?.status, 'cancelled');
    T.eq('after_current', j.after5s?.current, null);
    T.eq('after_block01', j.after5s?.block01, 'idle');
    T.eq('after_no_llm_call', j.after5s?.llm_calls, []);
    T.eq('after_no_late_llm_record', j.after5s?.ts_after_cancel_ms, []);
  },
  'p-export.mjs'(j, T) {
    T.eq('pptx_slides', j.pptx?.slides, 3);
    T.ok('pptx_xml_ok', Object.values(j.pptx?.xmlOk_self || {}).length === 3 && Object.values(j.pptx.xmlOk_self).every(Boolean));
    T.eq('pptx_app_slides', j.pptx?.app_xml_slides, '3');
    T.eq('html_no_script', j.html?.scriptTags, []);
    T.eq('html_no_external', j.html?.external, false);
    T.eq('html_md_escaped', j.html?.raw_img_in_markdown_section, false);
    T.eq('html_venue_escaped', j.html?.raw_venue_in_header, false);
    T.ok('html_title_escaped', typeof j.html?.title_tag === 'string' && j.html.title_tag.includes('&lt;img src=x onerror=alert(1)&gt;'));
    T.ok('html_no_raw_img_tag', !String(j.html?.header_slice || '').includes('<img') && !/<img[^>]*onerror/i.test(String(j.html?.header_slice || '')));
    T.ok('html_no_innerhtml_script', !j.html?.innerHTML && !String(j.html?.script_slice || '').includes('marked.parse'));
    T.eq('bibtex_no_backslash_brace', j.bibtex?.backslash_brace, false);
    T.eq('bibtex_braces_balanced', j.bibtex?.open_braces, j.bibtex?.close_braces);
    T.ok('bibtex_escapes', typeof j.bibtex?.bib === 'string' && j.bibtex.bib.includes('\\& 100\\% \\$x\\_1\\$') && j.bibtex.bib.includes('<b>bold</b>'));
    T.ok('csv_header', typeof j.csv?.header === 'string' && j.csv.header.startsWith('id,title,title_zh,year,venue,doi,arxiv_id,source,lab,field,status'));
    T.ok('csv_cr_quoted', j.csv?.has_quotes === true && String(j.csv?.line_json || '').includes('\\rTitle') && j.csv?.splits_rows === 2 && j.csv?.lines_on_cr === 2);
  },
  'p-g1.mjs'(j, T) {
    T.eq('no_error', j.error, undefined);
    const h = j.host || {};
    T.eq('evil_backup_403', h.evil_backup_status, 403);
    T.eq('evil_health_403', h.evil_health_status, 403);
    T.eq('evil_static_403', h.evil_static_status, 403);
    T.eq('cross_site_403', h.cross_site_status, 403);
    T.eq('bad_origin_403', h.bad_origin_status, 403);
    T.eq('good_200', h.good_status, 200);
    T.eq('localhost_200', h.localhost_status, 200);
    T.eq('backup_zip_ok', j.backup_ok?.status, 200);
    T.eq('backup_is_zip', j.backup_ok?.is_zip, true);
    const l = j.leak || {};
    T.eq('providers_json_no_plain', l.providers_json_plain, false);
    T.eq('settings_json_no_gh', l.settings_json_github_plain, false);
    T.eq('settings_json_no_oa', l.settings_json_openalex_plain, false);
    T.eq('sqlite_no_plain', l.sqlite_plain, false);
    T.eq('providers_redacted', l.providers_redacted, true);
    T.eq('settings_redacted', l.settings_redacted, true);
    T.ok('zip_entries', (j.entries || []).includes('manifest.json') && j.entries.includes('paperflow.sqlite') && j.entries.includes('RESTORE.md') && j.entries.includes('restore.mjs') && j.entries.includes('tables/providers.json'));
    T.eq('settings_echo_github', j.settings_echo?.githubToken, '******');
    T.eq('settings_echo_openalex', j.settings_echo?.openalexKey, '******');
  },
  'p-g1perf.mjs'(j, T) {
    T.eq('no_error', j.error, undefined);
    const r = j.result || {};
    T.eq('status', r.status, 200);
    T.ok('zip_includes_attachments', r.zip_bytes > 40 * 1024 * 1024);
    T.ok('health_polled', r.pings >= 5);
    T.ok('p95_reasonable', r.p95_ms < 1500);
    T.ok('max_reasonable', r.max_health_latency_ms < 5000);
  },
  'p-g3.mjs'(j, T) {
    T.eq('no_error', j.error, undefined);
    T.eq('chain_high', j.chainHigh, ['probe/model-high', 'probe/model-mid', 'probe/model-low']);
    T.eq('chain_low', j.chainLow, ['probe/model-low', 'probe/model-mid', 'probe/model-high']);
    const a = j.agent || {};
    T.ok('claim1_alice', a.claim1?.id === 'at_g3_1' && a.claim1?.claimed_by === 'alice' && a.claim1?.redispatched === false);
    T.eq('bob_409', a.bob_on_alice_task?.status, 409);
    T.eq('nobody_409', a.nobody_on_alice_task, 409);
    T.ok('alice_200', a.alice_on_alice_task?.status === 200 && a.alice_on_alice_task?.body?.status === 'done');
    T.ok('old_claim_carol', a.oldClaim?.id === 'at_g3_2' && a.oldClaim?.claimed_by === 'carol');
    T.ok('reclaim_dave', a.reClaim?.id === 'at_g3_2' && a.reClaim?.claimed_by === 'dave' && a.reClaim?.redispatched === true);
    T.eq('old_claimer_409', a.old_claimer_after_redispatch?.status, 409);
    T.ok('new_claimer_200', a.new_claimer_after_redispatch?.status === 200 && a.new_claimer_after_redispatch?.body?.status === 'done');
  },
  'p-g4.mjs'(j, T) {
    T.eq('no_error', j.g4_error, undefined);
    T.eq('ip_private_map', j.ip_private, {
      '127.0.0.1': true, '10.1.2.3': true, '172.16.0.1': true, '192.168.1.1': true, '169.254.1.1': true, '0.0.0.0': true,
      '::1': true, '::ffff:127.0.0.1': true, 'fe80::1': true, 'fc00::1': true, '8.8.8.8': false, '1.1.1.1': false, '2606:4700:4700::1111': false,
    });
    T.eq('parse_openalex', j.parseOpenAlex, [
      ['https://openalex.org/W2741809807', { workId: 'W2741809807' }],
      ['https://api.openalex.org/works/https://doi.org/10.1234/abc', { doi: '10.1234/abc' }],
      ['https://api.openalex.org/works/W123', { workId: 'W123' }],
    ]);
    const t = j.tick_no_backfill || {};
    T.ok('tick_no_backfill', t.backfilled === null && t.enabled_ran_scan === true && t.hasLastScan === true && t.disabled_ran_scan === false && (t.errors || 0) === 0);
    const o = j.openalex_mock || {};
    T.ok('openalex_mock_first', o.first?.existing === false && o.first?.title === 'OpenAlex Mock Paper' && o.first?.arxiv_id === '2401.12345' && o.first?.doi === '10.1234/abc' && o.first?.import_type === 'doi' && o.first?.pdfExists === true && o.first?.srcExists === true && o.first?.meta_tex === 'arxiv-e-print' && o.first?.noTex === false);
    T.ok('openalex_mock_dedup', o.second_existing === true && o.same_id === true);
    T.ok('openalex_mock_work_url', o.work_r?.existing === true && o.work_r?.title === 'OpenAlex Mock Paper' && o.work_r?.doi === '10.1234/abc' && o.work_r?.arxiv_id === '2401.12345' && o.work_r?.import_type === 'doi');
    const ad = j.addTo_fixed || {};
    T.ok('addTo_keeps_original', ad.in_page2 === false && ad.keeps_original === true && Array.isArray(ad.after) && ad.after.includes('inbox') && ad.after.includes('tracker-ai') && ad.put_body && Array.isArray(ad.put_body.collections) && ad.put_body.collections.length === 3);
    T.ok('export_filter', j.export_filter?.status === 200 && j.export_filter?.rows === 16 && j.export_filter?.all_read === true);
  },
  'p-g5.mjs'(j, T) {
    const s = j.static || {};
    for (const k of ['paper_reads_skill_mode_top', 'settings_label_input', 'tracker_copy_default_off', 'graph_default_burst', 'dashboard_burst_fields', 'library_badges', 'readme_21_tables', 'readme_autodeepread_off', 'pkg_engines_start', 'backup_copy_updated']) T.eq('static_' + k, s[k], true);
    T.eq('defaults_autodeepread_false', j.defaults?.settings_autoDeepRead, false);
    T.eq('overview_autodeepread_false', j.defaults?.overview_autoDeepRead, false);
    T.eq('start_up', j.no_warnings_start?.up, true);
    T.eq('start_stderr_empty', j.no_warnings_start?.stderr_len, 0);
    T.eq('start_no_experimental', j.no_warnings_start?.has_experimental, false);
    T.eq('defaults_no_error', j.defaults_error, undefined);
  },
  'p-g6.mjs'(j, T) {
    T.eq('tex_error', j.api_error, undefined);
    const t = j.tex || {};
    T.ok('tex_behaviour', t.href_text === true && t.href_url_not_leaked === true && t.footnote_marker === true && t.macro_dollar_literal === true && t.section_kind_tex_removed === true && arrEq(t.import_authors, ['Alice Smith', 'Bob Jones', 'Alexander the Great']));
    T.eq('compiler_budget', j.compiler, { clamped: 1500, normal: 50000 });
    T.eq('fake_result', j.fake, { points: [], tags: [], oldfmt: [], note: '（假数据）', flag: true });
    T.eq('digest_blank_before_abstract', j.digest?.has_blank_before_abstract, true);
    T.eq('digest_no_leading_blank', j.digest?.no_leading_blank, true);
    T.ok('llm_router', j.llm?.mode === 'agent' && j.llm?.mode_fn === 'agent' && j.llm?.counts_sum === true && j.llm?.providers === 0 && j.llm?.enabledProviders === 0 && j.llm?.active_len === 0);
    T.eq('sources_norm', j.sources, { upper: '2401.12345', lower: '2401.12345', mixed: '2401.99999', triage_empty_labs: 'needs_review' });
    T.ok('backup_missing_files', j.backup?.has_missing_field === true && (j.backup?.missing || []).length === 1 && j.backup.missing[0].kind === 'pdf_path' && j.backup?.files_in_manifest === 1);
    const a = j.api || {};
    T.ok('api_guards', a.collections_ok === true && a.builtin_before === true && a.post_builtin_status === 400 && a.builtin_protected === true && a.builtin_name_after === 'SCI文献结构化精读');
    T.ok('api_limits', a.graph_neg_status === 200 && a.runs_neg_status === 200 && a.tasks_neg_status === 200 && a.items_neg_status === 200 && a.stats_status === 200 && a.stats_pdfsMB_type === 'number' && a.collection_created === true);
  },
  'p-g7.mjs'(j, T) {
    T.eq('tex_tar', { bk: j.tex_tar?.backslash_normalized, ds: j.tex_tar?.dot_slash_stripped }, { bk: true, ds: true });
    T.eq('events_sources_only_https', j.events_sources?.only_https, true);
    const s = j.static || {};
    for (const k of ['md_sanitized', 'md_fallback_pre', 'paper_generic_markdown', 'run_null_guard', 'settings_run_id_guards', 'tracker_safe_url', 'tracker_no_raw_url_href', 'readme_post_next', 'dist_rebuilt']) T.eq('static_' + k, s[k], true);
    T.eq('api_error', j.api_error, undefined);
    const a = j.api || {};
    T.ok('api_post_next_claim', a.post_next_status === 200 && a.post_next_claims === true && a.post_next_empty === true);
    T.ok('api_get_compat', a.get_next_compat === true);
    T.ok('api_events_filtered', a.post_event_status === 200 && a.event_sources_filtered === true && Array.isArray(a.ledger_hit_sources) && a.ledger_hit_sources.length === 1 && a.ledger_hit_sources[0].url === 'https://example.org/ref');
    const n = j.npm_test || {};
    T.ok('unit_test_sealed', n.had_data_dir_before === false && n.data_dir_created === false && n.status === 0 && n.pass === 14 && n.fail === 0);
  },
  'p-ingest.mjs'(j, T) {
    T.eq('error', j.dedup_error, undefined);
    const r = j.rename_titleCache || {};
    T.ok('rename_title_cache', r.hitA_before === true && r.db_title === 'Beta Newtitleword probe 2025' && r.lookup_old_A === null && typeof r.lookup_new_B === 'string' && r.lookup_new_B.length > 0);
    const h = j.hub_raw_update || {};
    T.ok('hub_raw_update_fts', h.fts_title === 'Fresh heading brandnewtitlewordtwo probe' && h.papers_title === h.fts_title && h.fts_abstract === 'abstract specialkeywordthree text' && h.papers_abstract === h.fts_abstract);
    T.eq('delete_cascade', j.deletePaper_residual, { paper_gone: true, runs: 0, nodes: 0, events: 0, agent_tasks: 0 });
    const q = j.api_q || {};
    T.ok('api_q', q.originaltitlewordone?.total === 0 && q.brandnewtitlewordtwo?.total === 1 && q.specialkeywordthree?.total === 1);
    const u = j.upload_dedup || {};
    T.ok('upload_dedup', u.first?.status === 200 && u.first?.existing === false && u.second?.status === 200 && u.second?.existing === true && u.first?.id === u.second?.id && u.total === 1);
  },
  'p-lib.mjs'(j, T) {
    T.eq('no_error', j.error, undefined);
    const a = j.addTo || {};
    T.ok('addTo_context', a.page1_has_ppage1 === true && a.page2_has_ppage1 === false && a.p_undefined === true && arrEq(a.before, ['inbox', 'tracker-ai']) && arrEq(a.after, [a.cid]) && a.put_status === 200);
    const r = j.paper_runs || {};
    T.ok('paper_runs_shape', r.has_config === false && r.skill?.id === 'literature-deep-reading' && r.skill?.name === 'SCI文献结构化精读' && r.mode === 'model' && !r.keys.includes('config'));
    const li = j.list_item || {};
    T.ok('list_item_flags', arrEq(li.keys_pdf, ['has_pdf', 'has_tex']) && li.has_pdf === true && li.has_tex === false);
    const e = j.export_all || {};
    T.ok('export_bounded_2000', e.csv_status === 200 && e.csv_data_rows === 2000 && e.filtered_status_new_rows === 2000 && e.bibtex_entries === 2000);
  },
  'p-misc.mjs'(j, T) {
    T.eq('stats_error', j.stats_error, undefined);
    T.eq('infer_tier', j.inferTier, {
      'claude-opus-4@200k': 'high', 'o3@200k': 'high', 'o1@200k': 'high', 'gpt-4o@200k': 'low', 'claude-sonnet-4@200k': 'low', 'deepseek-v3@200k': 'low', 'gemini-pro@200k': 'high', 'gpt-4o-mini@200k': 'low',
      'claude-opus-4@1M': 'high', 'o3@1M': 'high', 'o1@1M': 'high', 'gpt-4o@1M': 'high', 'claude-sonnet-4@1M': 'high', 'deepseek-v3@1M': 'high', 'gemini-pro@1M': 'high', 'gpt-4o-mini@1M': 'low',
    });
    T.eq('parse_doi', j.parseDoi, { 'https://openalex.org/W2741809807': 'W2741809807', 'https://api.openalex.org/works/https://doi.org/10.1234/abc': '10.1234/abc', 'https://doi.org/10.1234/abc': '10.1234/abc', '10.1234/abc': '10.1234/abc' });
    T.eq('parse_arxiv_openalex_null', j.parseArxiv_openalex, null);
    T.eq('pump_empty_settings', j.pumpDeepRead_emptySettings, { started: 0, reason: '已关闭自动精读' });
    T.eq('pump_explicit_false', j.pumpDeepRead_explicitFalse, { started: 0, reason: '已关闭自动精读' });
    T.eq('compute_bursts', j.computeBursts_n, 1);
    const b = j.burst_row || {};
    T.ok('burst_row', b.window_start === '2026-12-01' && b.window_end === '2026-12-02' && JSON.parse(b.labs || '[]').sort().join(',') === 'google,openai' && b.title?.includes('openai / google 在 72 小时内先后发表 3 篇'));
    const ab = (j.api_stats_bursts || [])[0] || {};
    T.ok('api_bursts_fields', ab.window_start === '2026-12-01' && ab.window_end === '2026-12-02' && Array.isArray(ab.labs) && Array.isArray(ab.paper_ids) && ab.labs.includes('openai') && ab.labs.includes('google') && ab.paper_ids.length === 3);
  },
  'p-network.mjs'(j, T) {
    T.eq('ssrf_status', j.status, 400);
    T.eq('ssrf_error', j.body?.error, '禁止访问本机或内网地址');
    T.eq('listener_not_hit', j.listener_hits, 0);
    T.eq('listener_seen_empty', j.listener_seen, []);
  },
};

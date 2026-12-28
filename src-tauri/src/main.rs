// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "windows")]
mod webview2;

/// 启动早期日志的 target
#[cfg(target_os = "windows")]
const LOG_TARGET: &str = "mxu::startup";

fn main() {
    let cli = mxu_lib::commands::system::init_cli();

    #[cfg(target_os = "windows")]
    {
        // 单实例：同一安装目录已有实例时唤起其窗口并退出。
        // 放在自提权之前，避免已有实例时多弹一次 UAC
        if !mxu_lib::single_instance::acquire_or_activate() {
            return;
        }

        use mxu_lib::early_log;
        early_log::info(
            LOG_TARGET,
            &format!(
                "[startup] 进程启动 elevated={} exe={:?}",
                mxu_lib::commands::system::is_elevated(),
                std::env::current_exe().ok()
            ),
        );

        // 设置 WebView2 数据目录为程序所在目录下的 webview_data 文件夹
        // 这样可以避免用户名包含特殊字符（如中文）导致 WebView2 无法创建数据目录的问题
        if let Ok(exe_path) = std::env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                let webview_data_dir = exe_dir.join("cache").join("webview_data");
                // 确保目录存在
                let _ = std::fs::create_dir_all(&webview_data_dir);
                std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &webview_data_dir);

                // 检测已缓存的 WebView2 固定版本运行时
                // 验证目录包含关键文件以确保运行时完整可用
                if let Ok(webview2_runtime_dir) = webview2::get_webview2_runtime_dir() {
                    if webview2_runtime_dir.is_dir()
                        && webview2_runtime_dir.join("msedgewebview2.exe").exists()
                    {
                        std::env::set_var(
                            "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
                            &webview2_runtime_dir,
                        );
                        early_log::info(
                            LOG_TARGET,
                            &format!(
                                "[startup] 使用本地 WebView2 运行时: {}",
                                webview2_runtime_dir.display()
                            ),
                        );
                    } else if webview2_runtime_dir.is_dir() {
                        early_log::warn(
                            LOG_TARGET,
                            &format!(
                                "[startup] 本地 WebView2 运行时目录缺少 msedgewebview2.exe，忽略: {}",
                                webview2_runtime_dir.display()
                            ),
                        );
                    }
                }
            }
        }

        // 已有本地运行时时跳过检测，否则检测系统安装或自动下载
        if std::env::var_os("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER").is_none()
            && !webview2::ensure_webview2()
        {
            early_log::warn(LOG_TARGET, "[startup] WebView2 不可用，退出");
            std::process::exit(1);
        }

        // 启动时自动请求管理员权限：如果当前不是管理员，则自提权重启并退出当前进程
        // 说明：用户在 UAC 对话框中取消时，ShellExecuteEx 会返回 Err，此时继续以普通权限启动。
        // 调试模式下或传入 `--no-elevate` 时不请求管理员权限，方便开发调试与无值守 ADB 场景
        if !cfg!(debug_assertions)
            && !cli.no_elevate
            && !mxu_lib::commands::system::is_elevated()
        {
            let exe_path = match std::env::current_exe() {
                Ok(p) => p,
                Err(_) => {
                    // 获取路径失败就按普通权限继续
                    mxu_lib::run();
                    return;
                }
            };

            // 先释放单实例锁，否则提权后的新进程会被当成重复启动
            mxu_lib::single_instance::release();

            early_log::info(LOG_TARGET, "[startup] 非管理员权限，请求提权");
            let result = mxu_lib::elevation::relaunch_as_admin(&exe_path, false);

            match &result {
                Ok(_) => {
                    early_log::info(LOG_TARGET, "[startup] 提权进程已启动，退出当前进程");
                    // 新的管理员进程已启动，退出当前普通权限进程
                    std::process::exit(0);
                }
                Err(e) => early_log::warn(
                    LOG_TARGET,
                    &format!("[startup] 提权失败，以普通权限继续: {}", e),
                ),
            }

            // 提权失败（如用户取消 UAC），以普通权限继续运行，重新获取单实例锁
            if !mxu_lib::single_instance::acquire_or_activate() {
                return;
            }
        }
    }

    mxu_lib::run()
}

#[cfg(test)]
mod chaldea_audit_tests {
    use serde_json::json;

    #[test]
    fn p0_regression_fixtures_and_edge_cases() {
        // 1. Red Hare (No.231, skill 551550): Value (300%..600%) + Rate (60%..80%) scaling together
        let red_hare_skill = json!({
            "id": 551550,
            "name": "武芸百般（馬） A",
            "functions": [
                {
                    "funcId": 365,
                    "svals": [
                        {"Rate": 600, "Turn": 1, "Count": -1, "Value": 3000},
                        {"Rate": 620, "Value": 3300},
                        {"Rate": 640, "Value": 3600},
                        {"Rate": 660, "Value": 3900},
                        {"Rate": 680, "Value": 4200},
                        {"Rate": 700, "Value": 4500},
                        {"Rate": 720, "Value": 4800},
                        {"Rate": 740, "Value": 5100},
                        {"Rate": 760, "Value": 5400},
                        {"Rate": 800, "Value": 6000}
                    ]
                },
                {
                    "funcId": 215,
                    "svals": [{"Rate": 600, "Turn": 1, "Count": -1, "Value": 200}]
                },
                {
                    "funcId": 510,
                    "svals": [
                        {"Rate": 600, "Turn": 1, "Count": -1},
                        {"Rate": 620}, {"Rate": 640}, {"Rate": 660}, {"Rate": 680},
                        {"Rate": 700}, {"Rate": 720}, {"Rate": 740}, {"Rate": 760}, {"Rate": 800}
                    ]
                },
                {
                    "funcId": 283,
                    "svals": [{"Rate": 1000, "Turn": 1, "Count": -1}, {}, {}, {}, {}, {}, {}, {}, {}, {}]
                }
            ]
        });
        let base_funcs = vec![
            json!({"funcId": 365, "funcType": "addStateShort", "funcTargetType": "self", "funcTargetTeam": "player", "buffs": [{"type": "upStarweight", "name": "スター集中度アップ"}]}),
            json!({"funcId": 215, "funcType": "addStateShort", "funcTargetType": "self", "funcTargetTeam": "enemy", "buffs": [{"type": "upCriticalrate", "name": "クリティカル発生率アップ"}]}),
            json!({"funcId": 510, "funcType": "addStateShort", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "pierceInvincible", "name": "無敵貫通"}]}),
            json!({"funcId": 283, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "avoidance", "name": "回避"}]}),
            json!({"funcId": 201, "funcType": "addStateShort", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "upCriticaldamage", "name": "クリティカル威力アップ"}]}),
            json!({"funcId": 855, "funcType": "addState", "funcTargetType": "enemyAll", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "selfturnendFunction", "name": "恐怖"}]}),
            json!({"funcId": 352, "funcType": "addState", "funcTargetType": "enemyAll", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "stun", "name": "スタン"}]}),
            json!({"funcId": 7316, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "delayFunction", "name": "世界樹への生贄"}]}),
            json!({"funcId": 292, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "guts", "name": "ガッツ"}]}),
            json!({"funcId": 7317, "funcType": "addState", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "gutsFunction", "name": "ガッツ時発動(NP増加)"}]}),
            json!({"funcId": 5138, "funcType": "forceInstantDeath", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy"}),
            json!({"funcId": 461, "funcType": "gainNp", "funcTargetType": "self", "funcTargetTeam": "player"}),
            json!({"funcId": 470, "funcType": "hastenNpturn", "funcTargetType": "self", "funcTargetTeam": "enemy"}),
            json!({"funcId": 21107, "funcType": "addStateShort", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "attackAfterFunction", "name": "攻撃後発動"}]}),
            json!({"funcId": 21106, "funcType": "addStateShort", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "delayFunction", "name": "遅延発動"}]}),
            json!({"funcId": 5021, "funcType": "forceInstantDeath", "funcTargetType": "self", "funcTargetTeam": "playerAndEnemy"}),
            json!({"funcId": 726, "funcType": "addState", "funcTargetType": "ptOtherFull", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "downTolerance", "name": "弱体耐性ダウン"}]}),
            json!({"funcId": 727, "funcType": "addState", "funcTargetType": "ptOther", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "downTolerance", "name": "弱体耐性ダウン"}]}),
            json!({"funcId": 728, "funcType": "addState", "funcTargetType": "ptFull", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "upAtk", "name": "攻撃力アップ"}]}),
            json!({"funcId": 729, "funcType": "addState", "funcTargetType": "ptAll", "funcTargetTeam": "playerAndEnemy", "buffs": [{"type": "upAtk", "name": "攻撃力アップ"}]}),
        ];

        let rh_rows = mxu_lib::chaldea_data::parse_skill_effects_from_fixture(&red_hare_skill, &[], &base_funcs, false);
        assert_eq!(rh_rows.len(), 3, "enemy-only fid 215 must be hidden");
        let rh_star = &rh_rows[0];
        let val_m = rh_star.metrics.iter().find(|m| m.key == "Value").expect("missing Value metric");
        let rate_m = rh_star.metrics.iter().find(|m| m.key == "Rate").expect("missing Rate metric");
        assert!(val_m.varies && rate_m.varies);
        assert_eq!((val_m.values[0].as_str(), val_m.values[5].as_str(), val_m.values[9].as_str()), ("300%", "450%", "600%"));
        assert_eq!((rate_m.values[0].as_str(), rate_m.values[5].as_str(), rate_m.values[9].as_str()), ("60%", "70%", "80%"));
        assert_eq!(rh_star.duration.as_deref(), Some("1回合"));

        // 2. Setanta (No.379, skill 2212451): both crit dmg & star weight have varying Value + Rate, plus standalone Evade 2次·3回合
        let setanta_skill = json!({
            "id": 2212451,
            "name": "影郷の武練 B+",
            "functions": [
                {
                    "funcId": 201,
                    "svals": [
                        {"Rate": 600, "Turn": 3, "Count": -1, "Value": 300},
                        {"Rate": 640, "Value": 310}, {"Rate": 680, "Value": 320}, {"Rate": 720, "Value": 330}, {"Rate": 760, "Value": 340},
                        {"Rate": 800, "Value": 350}, {"Rate": 840, "Value": 360}, {"Rate": 880, "Value": 370}, {"Rate": 920, "Value": 380},
                        {"Rate": 1000, "Value": 400}
                    ]
                },
                {
                    "funcId": 365,
                    "svals": [
                        {"Rate": 600, "Turn": 3, "Count": -1, "Value": 3000},
                        {"Rate": 640, "Value": 3100}, {"Rate": 680, "Value": 3200}, {"Rate": 720, "Value": 3300}, {"Rate": 760, "Value": 3400},
                        {"Rate": 800, "Value": 3500}, {"Rate": 840, "Value": 3600}, {"Rate": 880, "Value": 3700}, {"Rate": 920, "Value": 3800},
                        {"Rate": 1000, "Value": 4000}
                    ]
                },
                {
                    "funcId": 283,
                    "svals": [{"Rate": 1000, "Turn": 3, "Count": 2}, {}, {}, {}, {}, {}, {}, {}, {}, {}]
                }
            ]
        });
        let st_rows = mxu_lib::chaldea_data::parse_skill_effects_from_fixture(&setanta_skill, &[], &base_funcs, false);
        assert_eq!(st_rows.len(), 3);
        let st_crit_v = st_rows[0].metrics.iter().find(|m| m.key == "Value").unwrap();
        let st_crit_r = st_rows[0].metrics.iter().find(|m| m.key == "Rate").unwrap();
        assert_eq!((st_crit_v.values[0].as_str(), st_crit_v.values[9].as_str()), ("30%", "40%"));
        assert_eq!((st_crit_r.values[0].as_str(), st_crit_r.values[9].as_str()), ("60%", "100%"));
        assert_eq!(st_rows[0].duration.as_deref(), Some("3回合"));
        let st_sw_v = st_rows[1].metrics.iter().find(|m| m.key == "Value").unwrap();
        let st_sw_r = st_rows[1].metrics.iter().find(|m| m.key == "Rate").unwrap();
        assert_eq!((st_sw_v.values[0].as_str(), st_sw_v.values[9].as_str()), ("300%", "400%"));
        assert_eq!((st_sw_r.values[0].as_str(), st_sw_r.values[9].as_str()), ("60%", "100%"));
        assert_eq!(st_rows[2].values, vec!["2次·3回合".to_string()]);

        // 3. Gilles de Rais Caster (No.32, skill 214350): Rate 100% + UseRate 30%->40% + 1次·5回合 + sub-skill 930010
        let gilles_skill = json!({
            "id": 214350,
            "name": "深淵の邪視 C",
            "functions": [{
                "funcId": 855,
                "svals": [
                    {"Rate": 1000, "Turn": 5, "Count": 1, "Value": 930010, "Value2": 1, "UseRate": 300},
                    {"Value2": 2, "UseRate": 310}, {"Value2": 3, "UseRate": 320}, {"Value2": 4, "UseRate": 330}, {"Value2": 5, "UseRate": 340},
                    {"Value2": 6, "UseRate": 350}, {"Value2": 7, "UseRate": 360}, {"Value2": 8, "UseRate": 370}, {"Value2": 9, "UseRate": 380},
                    {"Value2": 10, "UseRate": 400}
                ]
            }]
        });
        let terror_sub = json!({
            "id": 930010,
            "name": "恐怖",
            "functions": [{"funcId": 352, "svals": [{"Rate": 5000, "Turn": 1, "Count": -1}]}]
        });
        let gi_rows = mxu_lib::chaldea_data::parse_skill_effects_from_fixture(&gilles_skill, &[terror_sub], &base_funcs, false);
        assert_eq!(gi_rows.len(), 1);
        assert_eq!(gi_rows[0].rate.as_deref(), Some("赋予率100%"));
        assert_eq!(gi_rows[0].duration.as_deref(), Some("1次·5回合"));
        let gi_ur = gi_rows[0].metrics.iter().find(|m| m.key == "UseRate").expect("missing UseRate metric");
        assert!(gi_ur.varies);
        assert_eq!((gi_ur.values[0].as_str(), gi_ur.values[9].as_str()), ("30%", "40%"));
        assert_eq!(gi_rows[0].trigger.as_ref().map(|t| (t.skill_id, t.state.as_str())), Some((930010, "resolved")));
        assert_eq!(gi_rows[0].sub_effects.len(), 1);

        // 4. Cu Chulainn Caster (No.38, skill 899650 -> 966446 -> 966447): preserve order + 2nd-level NP +80%
        let cu_skill = json!({
            "id": 899650,
            "name": "泉にて EX",
            "functions": [{
                "funcId": 7316,
                "svals": [
                    {"Rate": 1000, "Turn": 1, "Count": -1, "Value": 966446, "Value2": 1},
                    {"Value2": 2}, {"Value2": 3}, {"Value2": 4}, {"Value2": 5},
                    {"Value2": 6}, {"Value2": 7}, {"Value2": 8}, {"Value2": 9}, {"Value2": 10}
                ]
            }]
        });
        let cu_966446 = json!({
            "id": 966446,
            "name": "世界樹への生贄",
            "functions": [
                {"funcId": 292, "svals": [{"Rate": 1000, "Turn": -1, "Count": 1, "Value": 1000}, {"Value": 1200}, {"Value": 1400}, {"Value": 1600}, {"Value": 1800}, {"Value": 2000}, {"Value": 2200}, {"Value": 2400}, {"Value": 2600}, {"Value": 3000}]},
                {"funcId": 7317, "svals": [{"Rate": 1000, "Turn": -1, "Count": 1, "Value": 966447, "Value2": 1}, {}, {}, {}, {}, {}, {}, {}, {}, {}]},
                {"funcId": 5138, "svals": [{"Rate": 5000}, {}, {}, {}, {}, {}, {}, {}, {}, {}]}
            ]
        });
        let cu_966447 = json!({
            "id": 966447,
            "name": "",
            "functions": [
                {"funcId": 461, "svals": [{"Rate": 1000, "Value": 8000}]},
                {"funcId": 470, "svals": [{"Rate": 1000, "Value": 2}]}
            ]
        });
        let cu_rows = mxu_lib::chaldea_data::parse_skill_effects_from_fixture(&cu_skill, &[cu_966446, cu_966447], &base_funcs, false);
        assert_eq!(cu_rows.len(), 1);
        assert_eq!(cu_rows[0].sub_effects.len(), 3, "order: guts -> gutsFunction -> forceInstantDeath");
        assert_eq!(cu_rows[0].sub_effects[0].func_id, 292);
        assert_eq!(cu_rows[0].sub_effects[1].func_id, 7317);
        assert_eq!(cu_rows[0].sub_effects[2].func_id, 5138);
        assert_eq!(cu_rows[0].sub_effects[2].values, vec!["500%"]);
        let guts_trig = cu_rows[0].sub_effects[1].trigger.as_ref().expect("2nd-level trigger missing");
        assert_eq!((guts_trig.skill_id, guts_trig.state.as_str()), (966447, "resolved"));
        assert_eq!(cu_rows[0].sub_effects[1].sub_effects.len(), 1, "enemy-only hastenNpturn hidden");
        assert_eq!(cu_rows[0].sub_effects[1].sub_effects[0].values, vec!["80%"]);

        // 5. Mandricardo (706353 -> 970404 -> 970405): delayed instant death nested in 2nd level
        let mandri_skill = json!({
            "id": 706353,
            "name": "間際の一撃 C+++",
            "functions": [{"funcId": 21107, "svals": [{"Rate": 1000, "Turn": 1, "Count": -1, "Value": 970404, "Value2": 1}]}]
        });
        let m_970404 = json!({
            "id": 970404,
            "functions": [{"funcId": 21106, "svals": [{"Rate": 5000, "Turn": 1, "Count": 1, "Value": 970405, "Value2": 1}]}]
        });
        let m_970405 = json!({
            "id": 970405,
            "functions": [{"funcId": 5021, "svals": [{"Rate": 5000}]}]
        });
        let ma_rows = mxu_lib::chaldea_data::parse_skill_effects_from_fixture(&mandri_skill, &[m_970404, m_970405], &base_funcs, false);
        assert_eq!(ma_rows[0].trigger.as_ref().unwrap().timing, "攻击后触发");
        assert_eq!(ma_rows[0].sub_effects[0].trigger.as_ref().unwrap().timing, "1回合后发动");
        assert_eq!(ma_rows[0].sub_effects[0].sub_effects[0].func_type, "forceInstantDeath");
        assert_eq!(ma_rows[0].sub_effects[0].sub_effects[0].values, vec!["500%"]);

        // 6. Jalter (No.106, skill 169450): ptOtherFull vs ptOther, ptFull vs ptAll
        let target_skill = json!({
            "id": 169450,
            "functions": [
                {"funcId": 726, "svals": [{"Rate": 5000, "Turn": -1, "Count": -1, "Value": 80}]},
                {"funcId": 727, "svals": [{"Rate": 5000, "Turn": -1, "Count": -1, "Value": 80}]},
                {"funcId": 728, "svals": [{"Rate": 1000, "Turn": 3, "Count": -1, "Value": 200}]},
                {"funcId": 729, "svals": [{"Rate": 1000, "Turn": 3, "Count": -1, "Value": 200}]}
            ]
        });
        let tgt_rows = mxu_lib::chaldea_data::parse_skill_effects_from_fixture(&target_skill, &[], &base_funcs, false);
        assert_eq!(tgt_rows[0].target, "己方其他全体（含后排）");
        assert_eq!(tgt_rows[0].target_type, "ptOtherFull");
        assert_eq!(tgt_rows[1].target, "己方其他全体");
        assert_eq!(tgt_rows[2].target, "己方全体（含后排）");
        assert_eq!(tgt_rows[3].target, "己方全体");

        // 7. Edge cases: same sub-skill twice in sibling branches, missing ref, cycle ref, sparse & explicit zero
        let shared_leaf = json!({"id": 990001, "functions": [{"funcId": 461, "svals": [{"Rate": 1000, "Value": 2000}]}]});
        let cycle_b = json!({"id": 990003, "functions": [{"funcId": 7316, "svals": [{"Rate": 1000, "Turn": 1, "Value": 990002, "Value2": 1}]}]});
        let cycle_a = json!({"id": 990002, "functions": [{"funcId": 7316, "svals": [{"Rate": 1000, "Turn": 1, "Value": 990003, "Value2": 1}]}]});
        let edge_skill = json!({
            "id": 990000,
            "functions": [
                {"funcId": 7316, "svals": [{"Rate": 1000, "Turn": 1, "Value": 990001, "Value2": 1}]},
                {"funcId": 21107, "svals": [{"Rate": 1000, "Turn": 1, "Value": 990001, "Value2": 1}]},
                {"funcId": 7316, "svals": [{"Rate": 1000, "Turn": 1, "Value": 999888, "Value2": 1}]},
                {"funcId": 7316, "svals": [{"Rate": 1000, "Turn": 1, "Value": 990002, "Value2": 1}]},
                {"funcId": 729, "svals": [{"Rate": 1000, "Turn": 3, "Value": 0}, {"Value": 100}, {}, {"Value": 300}]},
                {"funcId": 729, "svals": [{"Rate": 1000, "Turn": 3}, {"Value": 100}, {}, {"Value": 300}]}
            ]
        });
        let edge_rows = mxu_lib::chaldea_data::parse_skill_effects_from_fixture(
            &edge_skill,
            &[shared_leaf, cycle_a, cycle_b],
            &base_funcs,
            false,
        );
        // Same sub-skill 990001 in two sibling branches -> both resolved!
        assert_eq!(edge_rows[0].trigger.as_ref().unwrap().state, "resolved");
        assert_eq!(edge_rows[0].sub_effects[0].values, vec!["20%"]);
        assert_eq!(edge_rows[1].trigger.as_ref().unwrap().state, "resolved");
        assert_eq!(edge_rows[1].sub_effects[0].values, vec!["20%"]);
        // Missing sub-skill -> state == "missing"
        assert_eq!(edge_rows[2].trigger.as_ref().map(|t| (t.skill_id, t.state.as_str())), Some((999888, "missing")));
        // Cycle 990002 -> 990003 -> 990002 -> cycle detected on back-edge!
        assert_eq!(edge_rows[3].trigger.as_ref().unwrap().state, "resolved");
        assert_eq!(edge_rows[3].sub_effects[0].trigger.as_ref().unwrap().state, "resolved");
        assert_eq!(
            edge_rows[3].sub_effects[0].sub_effects[0].trigger.as_ref().map(|t| (t.skill_id, t.state.as_str())),
            Some((990002, "cycle"))
        );
        // Explicit zero + sparse {} inheritance: [0, 100, 0, 300] -> ["0%", "10%", "0%", "30%"]
        let zero_m = edge_rows[4].metrics.iter().find(|m| m.key == "Value").unwrap();
        assert_eq!(zero_m.values, vec!["0%", "10%", "0%", "30%"]);
        assert_eq!(zero_m.raw_values, vec![Some(0), Some(100), Some(0), Some(300)]);
        // Missing cell preservation (no filter_map shift!): [None, Some(100), None, Some(300)] -> ["—", "10%", "—", "30%"]
        let gap_m = edge_rows[5].metrics.iter().find(|m| m.key == "Value").unwrap();
        assert_eq!(gap_m.values, vec!["—", "10%", "—", "30%"]);
        assert_eq!(gap_m.raw_values, vec![None, Some(100), None, Some(300)]);
    }

    #[test]
    fn p0_regression_against_local_snapshot() {
        let dir = [
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-update-verification\game",
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-test\game",
        ]
        .iter()
        .map(std::path::Path::new)
        .find(|p| p.exists());
        let Some(dir) = dir else {
            println!("Skipping snapshot P0 test: no local snapshot found");
            return;
        };

        // Red Hare 551550
        let rh = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 551550).unwrap();
        let rh_sw = rh.iter().find(|r| r.func_id == 365).unwrap();
        let rh_v = rh_sw.metrics.iter().find(|m| m.key == "Value").unwrap();
        let rh_r = rh_sw.metrics.iter().find(|m| m.key == "Rate").unwrap();
        assert_eq!((rh_v.values[0].as_str(), rh_v.values[5].as_str(), rh_v.values[9].as_str()), ("300%", "450%", "600%"));
        assert_eq!((rh_r.values[0].as_str(), rh_r.values[5].as_str(), rh_r.values[9].as_str()), ("60%", "70%", "80%"));

        // Setanta 2212451
        let st = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 2212451).unwrap();
        let st_crit = st.iter().find(|r| r.func_id == 201).unwrap();
        assert_eq!(st_crit.metrics.iter().filter(|m| m.varies).count(), 2);
        let st_sw = st.iter().find(|r| r.func_id == 365).unwrap();
        assert_eq!(st_sw.metrics.iter().filter(|m| m.varies).count(), 2);
        let st_evade = st.iter().find(|r| r.func_id == 283).unwrap();
        assert_eq!(st_evade.values, vec!["2次·3回合".to_string()]);

        // Gilles Caster 214350
        let gi = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 214350).unwrap();
        assert_eq!(gi[0].rate.as_deref(), Some("赋予率100%"));
        assert_eq!(gi[0].duration.as_deref(), Some("1次·5回合"));
        let gi_ur = gi[0].metrics.iter().find(|m| m.key == "UseRate").unwrap();
        assert_eq!((gi_ur.values[0].as_str(), gi_ur.values[9].as_str()), ("30%", "40%"));

        // Cu Caster 899650
        let cu = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 899650).unwrap();
        let cu_delay = cu.iter().find(|r| r.func_id == 7316).unwrap();
        assert_eq!(cu_delay.sub_effects.len(), 3);
        assert_eq!(cu_delay.sub_effects[1].sub_effects[0].values, vec!["80%"]);

        // Mandricardo 706353
        let ma = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 706353).unwrap();
        let ma_atk = ma.iter().find(|r| r.func_id == 21107).unwrap();
        let ma_delay = ma_atk.sub_effects.iter().find(|r| r.func_id == 21106).unwrap();
        assert_eq!(ma_delay.sub_effects[0].func_type, "forceInstantDeath");
        assert_eq!(ma_delay.sub_effects[0].values, vec!["500%"]);

        // Jalter 169450
        let ja = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 169450).unwrap();
        let ja_tol = ja.iter().find(|r| r.func_id == 726).unwrap();
        assert_eq!(ja_tol.target, "己方其他全体（含后排）");
    }

    #[test]
    fn p1_synthetic_2d_np_level_x_oc_matrix() {
        // Synthetic fixture (source: synthetic test sample per docs/phase3-wiki-skill-refactor.md P1):
        // No real servant NP scales the exact same Value along both NP level and OC simultaneously in the 2026-10-26 snapshot.
        let synthetic_np = json!({
            "id": 9999001,
            "name": "Synthetic 2D NP",
            "functions": [{
                "funcId": 1001,
                "svals":  [{"Rate": 1000, "Value": 3000}, {"Value": 4000}, {"Value": 4500}, {"Value": 4750}, {"Value": 5000}],
                "svals2": [{"Value": 3500}, {"Value": 4500}, {"Value": 5000}, {"Value": 5250}, {"Value": 5500}],
                "svals3": [{"Value": 4000}, {"Value": 5000}, {"Value": 5500}, {"Value": 5750}, {"Value": 6000}],
                "svals4": [{"Value": 4500}, {"Value": 5500}, {"Value": 6000}, {"Value": 6250}, {"Value": 6500}],
                "svals5": [{"Value": 5000}, {"Value": 6000}, {"Value": 6500}, {"Value": 6750}, {"Value": 7000}]
            }]
        });
        let base_funcs = vec![
            json!({"funcId": 1001, "funcType": "damageNp", "funcTargetType": "enemyAll", "funcTargetTeam": "playerAndEnemy"})
        ];
        let rows = mxu_lib::chaldea_data::parse_skill_effects_from_fixture(&synthetic_np, &[], &base_funcs, true);
        assert_eq!(rows.len(), 1);
        let m = rows[0].metrics.iter().find(|m| m.key == "Value").expect("missing Value metric");
        assert_eq!(m.matrix_values.len(), 5, "expected 5 NP levels");
        assert_eq!(m.matrix_values[0], vec!["300%", "350%", "400%", "450%", "500%"]);
        assert_eq!(m.matrix_values[4], vec!["500%", "550%", "600%", "650%", "700%"]);
    }

    #[test]
    fn p1_regression_mash_and_castoria_against_local_snapshot() {
        let dir = [
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-update-verification\game",
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-test\game",
        ]
        .iter()
        .map(std::path::Path::new)
        .find(|p| p.exists());
        let Some(dir) = dir else {
            println!("Skipping snapshot P1 test: no local snapshot found");
            return;
        };

        // 1. Mash (No.1): skill 236000 unlock condition traces to quest 1000624 + overwriteClassPassive on Paladin form
        let mash = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 1, "cn").unwrap();
        let s236000 = mash.active_skills.iter().find(|s| s.id == 236000).expect("Mash 236000 missing");
        let uc = s236000.unlock_condition.as_ref().expect("Mash 236000 missing unlock_condition");
        assert_eq!(uc.cond_quest_id, 1000624);
        assert_eq!(uc.cond_limit_count, 3);
        assert!(uc.summary.as_deref().unwrap_or("").contains("1000624"));

        assert_eq!(mash.class_passives.len(), 2, "base Mash has 2 class passives");
        assert!(!mash.overwrite_class_passives.is_empty(), "Mash overwriteClassPassive must be parsed");
        assert!(mash.overwrite_class_passives[0].passive_ids.contains(&2478350));
        assert!(mash.overwrite_class_passives[0].passive_ids.contains(&2479147));
        let base_form = mash.combat_forms.iter().find(|f| f.id == "base").expect("Mash base form missing");
        let paladin_form = mash.combat_forms.iter().find(|f| f.id == "costume_17").expect("Mash paladin form missing");
        assert_eq!(base_form.class_passive_ids, vec![34550, 88350]);
        assert_eq!(paladin_form.class_passive_ids, vec![34550, 88350, 2478350, 2479147]);
        assert!(!mash.extra_passives_event.is_empty(), "Mash event passives separated");
        assert!(mash.extra_passives_main.iter().any(|e| e.skill.id == 970663), "Dreamfire Bond 15 in main/special");

        // 2. Castoria (No.284): skill 762550 carries skillAdd conditional name "アヴァロンの妖精 A" with quest 3001009, without duplicating effects
        let castoria = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 284, "cn").unwrap();
        let s762550 = castoria.active_skills.iter().find(|s| s.id == 762550).expect("Castoria 762550 missing");
        assert_eq!(s762550.original_name, "湖の加護 A");
        assert_eq!(s762550.name_variants.len(), 1);
        assert_eq!(s762550.name_variants[0].original_name, "アヴァロンの妖精 A");
        assert_eq!(s762550.name_variants[0].cond_quest_id, Some(3001009));
        // Only ONE skill record for 762550 (never fabricates a second fake skill card)
        assert_eq!(castoria.active_skills.iter().filter(|s| s.id == 762550).count(), 1);
        assert!(castoria.extra_passives_fixed.iter().any(|e| e.skill.id == 877550), "Fairy Eye A in fixed extra passives");
    }

    #[test]
    fn review_4_gaps_regression_against_local_snapshot() {
        let dir = [
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-update-verification\game",
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-test\game",
        ]
        .iter()
        .map(std::path::Path::new)
        .find(|p| p.exists());
        let Some(dir) = dir else {
            println!("Skipping 4-gaps snapshot test: no local snapshot found");
            return;
        };

        // 1. condBranchSkillInfo: Passionlip S3 (2511650) & Hassan-i-Sabbah S2 (2660550) must expand both branches non-empty
        let lip = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 2511650).unwrap();
        assert_eq!(lip.len(), 2, "Passionlip S3 must have 2 condBranchSkillInfo branches");
        assert_eq!(lip[0].condition.as_deref(), Some("选队友时"));
        assert_eq!(lip[1].condition.as_deref(), Some("选自身时"));
        assert!(!lip[0].sub_effects.is_empty() && !lip[1].sub_effects.is_empty());

        let hassan = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 2660550).unwrap();
        assert_eq!(hassan.len(), 2, "Hassan S2 must have 2 condBranchSkillInfo branches");
        assert!(!hassan[0].sub_effects.is_empty() && !hassan[1].sub_effects.is_empty());

        // 2. Cast threshold in skill.script: Mandricardo S3 (706353) must surface HP<=50%
        let mandri = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 273, "cn").unwrap();
        let m_s3 = mandri.active_skills.iter().find(|s| s.id == 706353).expect("Mandricardo 706353 missing");
        assert!(m_s3.cast_conditions.iter().any(|c| c == "HP≤50%"), "cast_conditions={:?}", m_s3.cast_conditions);

        // 3a. Andersen NP (500502): Value scales by OC (20%..40%, is_oc=true) while Rate scales by NP Level (60%..80%, is_oc=false)
        let andersen_np = mxu_lib::chaldea_data::parse_td_by_id_in_dir(dir, 500502).unwrap();
        let up_atk = andersen_np.iter().find(|r| r.func_id == 152).expect("Andersen upAtk missing");
        let atk_val = up_atk.metrics.iter().find(|m| m.key == "Value").unwrap();
        let atk_rate = up_atk.metrics.iter().find(|m| m.key == "Rate").unwrap();
        assert!(atk_val.is_oc && atk_val.varies);
        assert_eq!((atk_val.values[0].as_str(), atk_val.values[4].as_str()), ("20%", "40%"));
        assert!(!atk_rate.is_oc && atk_rate.varies, "Rate must be NP-level dimension, NOT OC!");
        assert_eq!((atk_rate.values[0].as_str(), atk_rate.values[4].as_str()), ("60%", "80%"));

        // 3b. Miyu strengthened NP (504102): multi-sub-skill IDs 966700..966704 merge HP heal 1000/1500/1750/1875/2000 (NP lv) + stars 5..25 (OC)
        let miyu_np = mxu_lib::chaldea_data::parse_td_by_id_in_dir(dir, 504102).unwrap();
        let miyu_trig = miyu_np.iter().find(|r| r.func_id == 7516).expect("Miyu 7516 missing");
        assert_eq!(miyu_trig.trigger.as_ref().unwrap().skill_ids, vec![966700, 966701, 966702, 966703, 966704]);
        let miyu_hp = miyu_trig.sub_effects.iter().find(|r| r.func_id == 445).expect("Miyu HP heal missing");
        assert!(!miyu_hp.is_oc);
        assert_eq!(miyu_hp.values, vec!["1000", "1500", "1750", "1875", "2000"]);
        let miyu_stars = miyu_trig.sub_effects.iter().find(|r| r.func_id == 476).expect("Miyu stars missing");
        assert!(miyu_stars.is_oc);
        assert_eq!(miyu_stars.values, vec!["5星", "10星", "15星", "20星", "25星"]);

        // 4a. Region default priority: Artoria (No.2) in CN defaults S1 to 5450 (领袖气质 B), NOT JP-only 2695650
        let artoria_cn = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 2, "cn").unwrap();
        let s5450 = artoria_cn.active_skills.iter().find(|s| s.id == 5450).unwrap();
        let s2695650 = artoria_cn.active_skills.iter().find(|s| s.id == 2695650).unwrap();
        assert!(s5450.is_default, "CN default S1 should be 5450 (Charisma B)");
        assert!(!s2695650.is_default, "JP-only strengthened S1 2695650 should not be CN default");

        // 4b. skillAdd beforeQuestClearTime deadline + multi-group extraPassive conditions
        let urd = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 470, "cn").unwrap();
        let u_sk = urd.active_skills.iter().find(|s| s.id == 2633550).unwrap();
        let nv_sum = u_sk.name_variants[0].cond_summary.as_deref().unwrap_or("");
        assert!(nv_sum.contains("2026-"), "beforeQuestClearTime deadline missing: {nv_sum}");

        let eliz = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 18, "cn").unwrap();
        let ep_940358 = eliz.extra_passives_event.iter().find(|e| e.skill.id == 940358).unwrap();
        let ep_sum = ep_940358.skill.unlock_condition.as_ref().and_then(|u| u.summary.as_deref()).unwrap_or("");
        assert!(ep_sum.contains("94138900"), "2nd extraPassive condition group dropped: {ep_sum}");
    }

    #[test]
    fn phase3_batch1_p0_snapshot_regressions() {
        let dir = [
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-update-verification\game",
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-test\game",
        ]
        .iter()
        .map(std::path::Path::new)
        .find(|p| p.exists());
        let Some(dir) = dir else {
            println!("Skipping Batch 1 P0 snapshot test: no local snapshot found");
            return;
        };

        // P0-2: Negative traits must render as 除〔...〕外 (never flipped to 仅〔...〕)
        let andersen = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 11552).unwrap();
        let a_row = andersen.iter().find(|r| r.func_id == 21046).expect("Andersen 21046 missing");
        let a_cond = a_row.condition.as_deref().unwrap_or("");
        assert!(a_cond.contains("除〔") && a_cond.contains("〕外"), "Andersen negative traits flipped: {a_cond}");

        let tell = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 2242450).unwrap();
        let t_row = tell.iter().find(|r| r.func_id == 21096).expect("William Tell 21096 missing");
        let t_cond = t_row.condition.as_deref().unwrap_or("");
        assert!(t_cond.contains("除〔") || t_cond.contains("非〔"), "William Tell negative trait flipped: {t_cond}");

        // No.258 Chen Gong passive 634450: fid 3852 (`donotNobleCondMismatch`, ShowState=-1) is a real gameplay guard
        // whose negative trait 1122 (`影`) must render as 除〔影〕外 (never 仅〔影〕), alongside fid 373.
        let cg_3852_cond = mxu_lib::chaldea_data::parse_func_condition_in_dir(dir, 3852)
            .unwrap()
            .unwrap_or_default();
        assert!(
            cg_3852_cond.contains("除〔影〕外") && !cg_3852_cond.contains("仅〔影〕"),
            "Chen Gong 634450 fid 3852 negative trait 1122 flipped: {cg_3852_cond}"
        );
        let cg_skill = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 634450).unwrap();
        assert!(cg_skill.iter().any(|r| r.func_id == 373), "Chen Gong 634450 fid 373 missing");
        let cg_3852_row = cg_skill
            .iter()
            .find(|r| r.func_id == 3852)
            .expect("Chen Gong real ShowState=-1 guard fid 3852 should be emitted");
        assert_eq!(cg_3852_row.label, "宝具发动条件限制");
        let cg_row_cond = cg_3852_row.condition.as_deref().unwrap_or("");
        assert!(
            cg_row_cond.contains("除〔影〕外") && !cg_row_cond.contains("仅〔影〕"),
            "Chen Gong emitted fid 3852 condition wrong: {cg_row_cond}"
        );

        // P0-3: addStateToField in NP 1002101 must format per-mille Value=200..400 as 20%..40%, NOT 200
        let np_1002101 = mxu_lib::chaldea_data::parse_td_by_id_in_dir(dir, 1002101).unwrap();
        let row_23236 = np_1002101.iter().find(|r| r.func_id == 23236).expect("fid 23236 missing");
        assert_eq!(
            row_23236.values,
            vec!["20%", "25%", "30%", "35%", "40%"],
            "addStateToField fid 23236 wrong OC values: {:?}",
            row_23236.values
        );
        for fid in [23242i64, 23248] {
            let row = np_1002101.iter().find(|r| r.func_id == fid).unwrap_or_else(|| panic!("fid {fid} missing"));
            assert_eq!(row.values, vec!["20%"], "addStateToField fid {fid} wrong value: {:?}", row.values);
        }

        // P0-4: DependFuncVals for gainNpFromTargets (Lambda 671650 & Yang Guifei 711550)
        // Note: enemy-side absorbNpturn mirrors (5046/5045, target=self, team=enemy) are intentionally filtered for player view.
        let lambda = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 671650).unwrap();
        let l_gain = lambda.iter().find(|r| r.func_id == 3957).expect("Lambda 3957 missing");
        assert_eq!((l_gain.values[0].as_str(), l_gain.values[9].as_str()), ("每体+20%", "每体+30%"));
        assert!(
            l_gain.sub_effects.iter().any(|s| s.func_id == 3962),
            "Lambda DependFuncId 3962 should expand into sub_effects: {:?}",
            l_gain.sub_effects
        );
        assert!(lambda.iter().all(|r| r.func_id != 5046), "Enemy-side mirror 5046 should stay filtered");

        let yang = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 711550).unwrap();
        let y_gain = yang.iter().find(|r| r.func_id == 5043).expect("Yang 5043 missing");
        assert_eq!((y_gain.values[0].as_str(), y_gain.values[9].as_str()), ("每体+10%", "每体+20%"));
        assert!(
            y_gain.sub_effects.iter().any(|s| s.func_id == 474 && s.values == vec!["1格"]),
            "Yang DependFuncId 474 should expand into sub_effects with 1格: {:?}",
            y_gain.sub_effects
        );
        assert!(yang.iter().all(|r| r.func_id != 5045), "Enemy-side mirror 5045 should stay filtered");

        // P0-5: RatioHPHigh/RatioHPLow (Passionlip 355551), ParamAdd/ParamMax (Angra 458900), negative Rate (635451 fid 3862)
        let lip = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 355551).unwrap();
        let lip_atk = lip.iter().find(|r| r.func_id == 2465).expect("Passionlip 2465 missing");
        assert_eq!(lip_atk.values[0], "10%~30%", "RatioHPHigh/Low dropped: {:?}", lip_atk.values);
        assert!(lip_atk.condition.as_deref().unwrap_or("").contains("HP越低越高"));

        let angra = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 458900).unwrap();
        let ang_atk = angra.iter().find(|r| r.func_id == 102).expect("Angra 102 missing");
        assert!(
            ang_atk.values[0].contains("20%") && ang_atk.values[0].contains("上限100%"),
            "Angra ParamAdd/ParamMax dropped: {:?}",
            ang_atk.values
        );

        let neg_rate_sk = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 635451).unwrap();
        let neg_rate_row = neg_rate_sk.iter().find(|r| r.func_id == 3862).expect("635451 fid 3862 missing");
        assert!(
            neg_rate_row.condition.as_deref().map(|s| s.contains("前置效果成功时")).unwrap_or(false)
                && neg_rate_row.rate.as_deref() == Some("赋予率500%")
                && neg_rate_row.metrics.iter().any(|m| m.key == "Rate" && m.raw_values.iter().any(|v| matches!(v, Some(x) if *x < 0))),
            "Negative Rate was silently dropped or mislabeled: {:?}",
            neg_rate_row
        );

        // P0-6: CE farming effects (`followerVals` on Teatime 991520, `DropRateCount` on 992947, `eventDropUp` on 5757)
        let teatime = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 991520).unwrap();
        assert!(teatime.iter().any(|r| r.label == "羁绊点数提升" && r.values == vec!["+1%"] || r.values == vec!["+5%"] || r.values[0].ends_with('%')));
        assert!(
            teatime.iter().any(|r| r.label.contains("助战") && r.values[0].contains('%')),
            "Teatime followerVals sibling row missing: {:?}",
            teatime
        );
        let drop_rate_ce = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 992947).unwrap();
        assert_eq!(drop_rate_ce[0].label, "掉落率提升");
        assert_eq!(drop_rate_ce[0].values, vec!["+5%"]);

        // P0-7: CE No.28 Imaginary Element MLB grouping & preserved slot/is_mlb
        let ce28 = mxu_lib::chaldea_data::parse_ce_snapshot_in_dir(dir, 28, "cn").unwrap();
        assert_eq!(ce28.skills.len(), 4, "CE No.28 has 2 non-MLB + 2 MLB skills");
        let non_mlb: Vec<_> = ce28.skills.iter().filter(|s| !s.is_mlb).collect();
        let mlb: Vec<_> = ce28.skills.iter().filter(|s| s.is_mlb).collect();
        assert_eq!(non_mlb.len(), 2, "CE No.28 must have exactly 2 non-MLB skills");
        assert_eq!(mlb.len(), 2, "CE No.28 must have exactly 2 MLB skills");
        assert_eq!(non_mlb[0].slot, 1);
        assert_eq!(non_mlb[1].slot, 2);
        assert!(mlb[0].unlock_condition.as_ref().and_then(|u| u.summary.as_deref()).unwrap_or("").contains("满破"));
    }

    #[test]
    fn phase3_batch2_p1_snapshot_regressions() {
        let dir = [
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-update-verification\game",
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-test\game",
        ]
        .iter()
        .map(std::path::Path::new)
        .find(|p| p.exists());
        let Some(dir) = dir else {
            println!("Skipping Batch 2 P1 snapshot test: no local snapshot found");
            return;
        };

        // P1-1: NP unlockCondition, npDistribution, per-card npGain (Kiritsugu No.109 has distinct arts/buster/quick rates)
        let kiritsugu = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 109, "cn").unwrap();
        assert!(!kiritsugu.noble_phantasms.is_empty());
        let k_np = &kiritsugu.noble_phantasms[0];
        assert!(!k_np.np_distribution.is_empty(), "npDistribution missing");
        let k_gain = k_np.np_gain.as_ref().expect("per-card npGain missing");
        assert!(k_gain.arts > 0.0 && k_gain.np > 0.0 && (k_gain.arts - k_gain.np).abs() > 1e-4, "expected distinct per-card NP gain rates: {:?}", k_gain);
        assert!(
            kiritsugu.noble_phantasms.iter().any(|n| n.unlock_condition.is_some()),
            "strengthened NP should carry unlock_condition"
        );

        // P1-2: State modifiers (Oberon 904650 UnSubState, Chloe 2255550 ForceSubState, Aoko 2352450 SameBuffLimitNum)
        let oberon = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 904650).unwrap();
        assert!(
            oberon.iter().any(|r| r.state_modifiers.iter().any(|m| m == "不可解除")),
            "Oberon 904650 missing UnSubState modifier"
        );
        let chloe = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 2255550).unwrap();
        assert!(
            chloe.iter().any(|r| r.state_modifiers.iter().any(|m| m == "强制解除")),
            "Chloe 2255550 missing ForceSubState modifier"
        );
        let aoko = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 2352450).unwrap();
        assert!(
            aoko.iter().any(|r| r.state_modifiers.iter().any(|m| m.starts_with("最大叠层"))),
            "Aoko 2352450 missing SameBuffLimitNum modifier"
        );

        // P1-4: Command Code No.1 localized CN comment from wiki.commandCodes.json + CC trigger timing
        let cc1 = mxu_lib::chaldea_data::parse_cc_snapshot_in_dir(dir, 1, "cn").unwrap();
        assert!(cc1.comment.contains("解开") || cc1.comment.contains("崩坏"), "CC No.1 comment not localized: {}", cc1.comment);

        // P1-5: Special scripts & NP special attack edge cases
        let eresh_np = mxu_lib::chaldea_data::parse_td_by_id_in_dir(dir, 3300201).unwrap();
        assert!(
            eresh_np.iter().any(|r| r.label == "阶段特攻加成" && r.condition.as_deref().unwrap_or("").contains("好感度")),
            "Space Ereshkigal damageNpBattlePointPhase should resolve BattlePoint name: {:?}",
            eresh_np.iter().map(|r| (&r.label, &r.condition)).collect::<Vec<_>>()
        );
        let ocr_ce = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 990594).unwrap();
        assert!(
            ocr_ce.iter().any(|r| r.func_id == 4852 && r.values[0].contains("200%")),
            "overwriteClassRelation >3 classes dropped: {:?}",
            ocr_ce
        );
        let poison_heal = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 2208550).unwrap();
        assert!(poison_heal.iter().any(|r| r.buff_type.as_deref() == Some("hpReduceToRegain") && r.values[0].contains("转回复")));
        let bconv = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 2188000).unwrap();
        assert!(bconv.iter().any(|r| r.buff_type.as_deref() == Some("buffConvert") && r.values[0].contains("→")));
        let cls_chg = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 2423550).unwrap();
        assert!(cls_chg.iter().any(|r| r.buff_type.as_deref() == Some("overwriteBattleclass") && r.values[0].contains("职阶")));
        let add_sk = mxu_lib::chaldea_data::parse_skill_by_id_in_dir(dir, 970409).unwrap();
        assert!(
            add_sk.iter().any(|r| r.func_type == "additionalSkill" && r.trigger.as_ref().map(|t| t.skill_id) == Some(970412)),
            "additionalSkillId 970412 not expanded"
        );

        // P1-6: Mash overwriteClassPassive uses actual costume name (NOT raw `灵衣 #11`)
        let mash = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 1, "cn").unwrap();
        assert!(
            !mash.overwrite_class_passives[0].label.contains("#11"),
            "overwriteClassPassive still shows raw costume ID: {}",
            mash.overwrite_class_passives[0].label
        );
    }

    #[test]
    fn audit_all_489_servants_programmatic() {
        let dir = [
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-update-verification\game",
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-test\game",
        ]
        .iter()
        .map(std::path::Path::new)
        .find(|p| p.exists());
        let Some(dir) = dir else {
            println!("Skipping 489-servant audit: local dataset not found");
            return;
        };
        let (report, counts) =
            mxu_lib::chaldea_data::audit_all_entities_with_counts_in_dir(dir).expect("audit failed");
        println!("{report}");

        // P1-7: Real zero-tolerance assertions across all servants, CEs, CCs, MCs, extraPassives, overwriteClassPassives, and transformServants!
        for zero_cat in [
            "raw_english_label",
            "empty_values",
            "unemitted_func",
            "missing_base_function",
            "missing_class_relation_pct",
            "missing_card_type_change_target",
            "missing_hp_higher",
            "missing_hp_lower",
            "missing_damage_release",
            "missing_opp_buff_type",
            "missing_star_higher",
            "missing_triggered_hp_range",
            "missing_friendship_cond",
            "missing_ratio_hp_low",
            "missing_rate_lt_100",
            "missing_use_rate",
            "unexpanded_sub_skill",
            "missing_delay_np_turn",
            "missing_np_special_atk",
            "missing_numeric_value",
            "missing_functvals_cond",
            "missing_funcquest_tvals_cond",
            "missing_ck_self_card",
            "duplicate_row",
        ] {
            let hit = counts.get(zero_cat).copied().unwrap_or(0);
            assert_eq!(hit, 0, "Programmatic audit failed: {zero_cat} had {hit} hits");
        }
    }

    #[test]
    fn phase3_wiki_skill_gap_closure_regressions() {
        let dir = [
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-update-verification\game",
            r"c:\Users\hepta\Documents\Codex\FGAA\.cache\chaldea-test\game",
        ]
        .iter()
        .map(std::path::Path::new)
        .find(|p| p.exists());
        let Some(dir) = dir else {
            println!("Skipping wiki skill gap closure snapshot test: no local snapshot found");
            return;
        };

        // 1. actIndividuality on Bond CE No.191 (Artoria Saber, svtId=100100)
        let ce191 = mxu_lib::chaldea_data::parse_ce_snapshot_in_dir(dir, 191, "cn").unwrap();
        assert!(
            ce191
                .skills
                .iter()
                .any(|s| s.cast_conditions.iter().any(|c| c.contains("阿尔托莉雅") && c.contains("(Saber)") && c.contains("装备时生效"))),
            "CE No.191 actIndividuality missing servant+class restriction: {:?}",
            ce191.skills.iter().map(|s| &s.cast_conditions).collect::<Vec<_>>()
        );

        // 2. svt.battlePoints (No.417 Space Ereshkigal + No.475 Beni-enma Berserker)
        let eresh = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 417, "cn").unwrap();
        assert_eq!(eresh.battle_points.len(), 1, "No.417 should have 1 battlePoint");
        let bp417 = &eresh.battle_points[0];
        assert_eq!(bp417.id, 3300200);
        assert!(bp417.name.contains("好感度"), "unexpected No.417 BP name: {}", bp417.name);
        assert_eq!(bp417.phases.len(), 10);
        assert_eq!((bp417.phases[0].phase, bp417.phases[0].value, bp417.phases[0].name.as_str()), (1, 0, "Mate"));
        assert_eq!((bp417.phases[9].phase, bp417.phases[9].value, bp417.phases[9].name.as_str()), (10, 90, "Destiny"));

        let beni = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 475, "cn").unwrap();
        assert_eq!(beni.battle_points.len(), 1, "No.475 should resolve constData battlePoint 705300");
        let bp475 = &beni.battle_points[0];
        assert_eq!(bp475.id, 705300);
        assert!(bp475.name.contains("满腹"), "unexpected No.475 BP name: {}", bp475.name);
        assert!(bp475.is_percentage);
        assert_eq!(bp475.phases.len(), 4);
        assert_eq!(bp475.phases[0].display_value, "0%");
        assert_eq!(bp475.phases[1].display_value, "50%");
        assert_eq!(bp475.phases[3].display_value, "100%");
        assert_eq!(bp475.phases[3].name, "满腹");

        // 3. questRelease JP & regional release dates (Artoria CN/JP + Kiritsugu NA)
        let artoria_cn = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 2, "cn").unwrap();
        let art_sk = artoria_cn.active_skills.iter().find(|s| s.id == 756450).expect("Artoria 756450 missing");
        let art_uc = art_sk.unlock_condition.as_ref().expect("Artoria 756450 unlock missing");
        assert!(art_uc.summary.as_deref().unwrap_or("").contains("94052299"));
        assert_eq!(art_uc.jp_release_date.as_deref(), Some("2020-08-10"));
        assert_eq!(art_uc.region_release_date.as_deref(), Some("2021-08-10"));
        assert_eq!(art_uc.region_release_region.as_deref(), Some("CN"));

        let artoria_jp = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 2, "jp").unwrap();
        let art_sk_jp = artoria_jp.active_skills.iter().find(|s| s.id == 756450).unwrap();
        let art_uc_jp = art_sk_jp.unlock_condition.as_ref().unwrap();
        assert_eq!(art_uc_jp.jp_release_date.as_deref(), Some("2020-08-10"));
        assert_eq!(art_uc_jp.region_release_date, None, "JP region must not duplicate region_release_date");

        let kiri_na = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 109, "na").unwrap();
        let kiri_np = kiri_na.noble_phantasms.iter().find(|n| n.id == 601502).expect("Kiritsugu NP 601502 missing");
        let kiri_uc = kiri_np.unlock_condition.as_ref().expect("Kiritsugu NP unlock missing");
        assert_eq!(kiri_uc.jp_release_date.as_deref(), Some("2017-11-02"));
        assert_eq!(kiri_uc.region_release_date.as_deref(), Some("2017-11-02"));
        assert_eq!(kiri_uc.region_release_region.as_deref(), Some("NA"));

        // 4. svt.ascensionAdd.overwriteSkillName (No.441, No.456 incl. costume 11, No.471)
        let typhon = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 441, "cn").unwrap();
        let t_sk = typhon.active_skills.iter().find(|s| s.id == 2504650).expect("Typhon 2504650 missing");
        assert!(
            t_sk.name_variants.iter().any(|nv| {
                nv.original_name == "祈りなるかな EX"
                    && nv.cond_summary.as_deref().unwrap_or("").contains("灵基 3&4")
            }),
            "Typhon overwriteSkillName missing: {:?}",
            t_sk.name_variants
        );

        let kondo = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 456, "cn").unwrap();
        let k_sk = kondo.active_skills.iter().find(|s| s.id == 2563550).expect("Kondo 2563550 missing");
        let k_nv = k_sk
            .name_variants
            .iter()
            .find(|nv| nv.original_name == "真打・虎徹 A")
            .expect("Kondo overwriteSkillName missing");
        let k_cond = k_nv.cond_summary.as_deref().unwrap_or("");
        assert!(
            k_cond.contains("灵基 1&2&3&4") && k_cond.contains("灵衣「") && !k_cond.contains("#11"),
            "Kondo overwriteSkillName condition should resolve costume name cleanly: {k_cond}"
        );

        let ascalaphus = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 471, "cn").unwrap();
        let a_sk = ascalaphus.active_skills.iter().find(|s| s.id == 2642550).expect("Ascalaphus 2642550 missing");
        assert!(
            a_sk.name_variants.iter().any(|nv| {
                nv.original_name == "現世と冥府を繋ぐもの A"
                    && nv.cond_summary.as_deref().unwrap_or("").contains("灵基 3&4")
            }),
            "Ascalaphus overwriteSkillName missing: {:?}",
            a_sk.name_variants
        );

        // 5. extraPassive event_names -> war_names fallback eliminates raw JP event titles (Tunguska, Mississippi)
        let mash = mxu_lib::chaldea_data::parse_servant_p1_snapshot_in_dir(dir, 1, "cn").unwrap();
        let tunguska = mash
            .extra_passives_main
            .iter()
            .chain(mash.extra_passives_event.iter())
            .find(|e| e.skill.id == 940237)
            .expect("Mash Tunguska extraPassive 940237 missing");
        assert!(
            tunguska.event_name.as_deref().unwrap_or("").contains("通古斯卡"),
            "Tunguska event name should localize via war_names: {:?}",
            tunguska.event_name
        );
        let mississippi = mash
            .extra_passives_event
            .iter()
            .find(|e| e.skill.id == 940250)
            .expect("Mash Mississippi extraPassive 940250 missing");
        assert!(
            mississippi.event_name.as_deref().unwrap_or("").contains("密西西比"),
            "Mississippi event name should localize via war_names: {:?}",
            mississippi.event_name
        );
    }
}

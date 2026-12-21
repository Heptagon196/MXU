package io.github.heptagon196.fgaa

import android.app.AlertDialog
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.ContextThemeWrapper
import android.widget.*
import org.json.JSONObject
import java.util.concurrent.Executors

/** Native workflow; no background WebView timers or persisted temporary options. */
internal class CurrentPageLauncher(private val host: OverlayHost, private val changed: () -> Unit) {
    private val context = host.context
    companion object {
        private const val PREFS_NAME = "overlay-launcher"
        private const val PREF_SERVER = "server"
        internal val SUPPORTED_SERVERS = arrayOf("Cn", "Tw", "Jp", "Jp BFGO", "En", "En BFGO", "Kr")

        fun getServer(context: Context): String {
            val prefs = context.getSharedPreferences(PREFS_NAME, 0)
            val stored = prefs.getString(PREF_SERVER, "Cn")
            return if (stored != null && stored in SUPPORTED_SERVERS) stored else "Cn"
        }

        fun setServer(context: Context, server: String): String {
            require(server in SUPPORTED_SERVERS) { "Unsupported overlay server: $server" }
            context.getSharedPreferences(PREFS_NAME, 0).edit().putString(PREF_SERVER, server).apply()
            return server
        }
    }
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val theme = ContextThemeWrapper(context, android.R.style.Theme_DeviceDefault_Dialog_Alert)
    private fun dp(value: Int) = (value * context.resources.displayMetrics.density).toInt()
    private var dialog: AlertDialog? = null
    @Volatile private var destroyed = false
    @Volatile private var cancelled = false
    private var submitted = false
    private var taskId: Long? = null
    private var instance = ""
    var detecting = false; private set
    val active get() = dialog != null || detecting || submitted
    private fun dismiss() { dialog?.dismiss(); dialog = null }
    private fun present(view: AlertDialog) {
        if (destroyed || !host.isAlive()) return
        dismiss()
        dialog = view
        view.window?.setType(host.windowType)
        view.setOnDismissListener { if (dialog === view) dialog = null }
        runCatching { view.show() }.onFailure { dialog = null; android.util.Log.w("FGAA", "Current-page dialog failed", it) }
    }
    private fun failure(message: Int = R.string.overlay_launch_failed_detail) {
        present(AlertDialog.Builder(theme).setTitle(R.string.overlay_start_failed).setMessage(message)
            .setPositiveButton(android.R.string.ok, null).create())
    }
    fun show(data: JSONObject) {
        if (active || destroyed || !host.isAlive()) return
        if (!data.optBoolean("canDetect")) { failure(R.string.overlay_no_presets); return }
        val servers = SUPPORTED_SERVERS
        var selected = servers.indexOf(getServer(context)).coerceAtLeast(0)
        present(AlertDialog.Builder(theme).setTitle(R.string.overlay_server)
            .setSingleChoiceItems(context.resources.getStringArray(R.array.overlay_servers), selected) { _, index -> selected = index }
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.overlay_detect) { _, _ ->
                val server = servers[selected]
                setServer(context, server)
                dismiss()
                detecting = true; cancelled = false; taskId = null; changed()
                // Let WindowManager remove the chooser before the live frame is sampled.
                main.postDelayed({
                    if (cancelled || destroyed) {
                        detecting = false; changed()
                        if (destroyed) worker.shutdown()
                        return@postDelayed
                    }
                    worker.execute {
                        if (LocalShizukuCapture.active()) {
                            LocalShizukuCapture.prepareForOverlayLaunch()
                        }
                        val reply = runCatching { JSONObject(NativeFgaBridge.detectPage(data.getLong("revision"), server) ?: "{}") }
                        main.post {
                            val result = reply.getOrNull()
                            if (result?.has("taskId") != true) {
                                detecting = false; changed()
                                if (!cancelled && !destroyed) failure()
                                if (destroyed) worker.shutdown()
                            } else {
                                taskId = result.getLong("taskId"); instance = result.getString("instanceId")
                                poll(data, server)
                            }
                        }
                    }
                }, 250)
            }.create())
    }
    fun cancelDetection() { if (detecting) cancelled = true }
    private fun poll(data: JSONObject, server: String) {
        val id = taskId ?: return
        worker.execute {
            val status = runCatching { JSONObject(NativeFgaBridge.pollDetection(instance, id, cancelled || destroyed) ?: "{}") }.getOrNull()
            val result = NativeFgaBridge.detectionResult(id)?.let { runCatching { JSONObject(it) }.getOrNull() }
            main.post {
                if (status?.optBoolean("active") == true) {
                    main.postDelayed({ poll(data, server) }, 250)
                } else {
                    detecting = false; changed()
                    if (destroyed) { worker.shutdown(); return@post }
                    if (cancelled) return@post
                    val payload = result?.optJSONObject("payload")
                    val details = payload?.optJSONObject("details")
                    if (payload?.optString("reason") != "launcher_detected" || payload.optString("status") != "completed"
                        || details?.optBoolean("requiresConfirmation") != true) { failure(R.string.overlay_detection_failed); return@post }
                    choose(data, server, details.getString("mode"))
                }
            }
        }
    }
    private fun choose(data: JSONObject, server: String, mode: String?) {
        val entries = data.optJSONArray("launchers")
        val choices = (0 until (entries?.length() ?: 0)).map { entries!!.getJSONObject(it) }.filter {
            it.getString("server") == server && (mode == null || it.getString("mode") == mode || (mode == "SupportImageMaker" && it.getString("mode") == "Battle"))
        }
        val builder = AlertDialog.Builder(theme).setTitle(R.string.overlay_confirm_function)
            .setNegativeButton(android.R.string.cancel, null)
        if (choices.isEmpty()) builder.setMessage(R.string.overlay_no_matching_config)
        else builder.setItems(choices.map { it.getString("label") }.toTypedArray()) { _, index ->
                dismiss(); edit(data.getLong("revision"), choices[index])
            }
        if (mode != null) builder.setNeutralButton(R.string.overlay_other_functions) { _, _ ->
            dismiss(); choose(data, server, null)
        }
        present(builder.create())
    }
    private fun edit(revision: Long, template: JSONObject) {
        val fields = template.getJSONArray("fields")
        val values = JSONObject()
        val checks = mutableListOf<() -> Boolean>()
        val column = LinearLayout(theme).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(4), dp(20), dp(4)) }
        val numberViews = mutableMapOf<String, EditText>()
        val numberButtons = mutableMapOf<String, List<Button>>()
        fun dependent(key: String): Boolean = when (key) {
            "refill_count" -> values.optString("refill_resource", "none") != "none"
            "limit_runs", "limit_mats", "limit_ces" -> values.optBoolean("should_$key")
            "fp_limit" -> values.optBoolean("should_fp_limit")
            "max_gold_ember_set_size", "max_gold_ember_total_count" -> template.getString("mode") != "Lottery" || values.optBoolean("receive_embers_when_gift_box_full")
            else -> true
        }
        fun dependencies() { numberViews.forEach { (key, view) ->
            view.isEnabled = dependent(key)
            numberButtons[key]?.forEach { it.isEnabled = view.isEnabled }
        } }
        for (index in 0 until fields.length()) {
            val field = fields.getJSONObject(index)
            val key = field.getString("key")
            values.put(key, field.get("value"))
            when (field.getString("kind")) {
                "boolean" -> column.addView(Switch(theme).apply {
                    text = field.getString("label"); isChecked = field.getBoolean("value")
                    setPadding(0, dp(6), 0, dp(6))
                    setOnCheckedChangeListener { _, checked -> values.put(key, checked); dependencies() }
                })
                "number" -> {
                    val row = LinearLayout(theme).apply { gravity = android.view.Gravity.CENTER_VERTICAL }
                    row.addView(TextView(theme).apply { text = field.getString("label") }, LinearLayout.LayoutParams(0, -2, 1f))
                    val input = EditText(theme).apply {
                        inputType = InputType.TYPE_CLASS_NUMBER; setSingleLine(); setText(field.get("value").toString())
                        contentDescription = field.getString("label")
                    }
                    numberViews[key] = input
                    fun step(delta: Int) = Button(theme).apply {
                        text = if (delta < 0) "−" else "+"
                        contentDescription = context.getString(if (delta < 0) R.string.overlay_decrease else R.string.overlay_increase, field.getString("label"))
                        setOnClickListener {
                            val current = input.text.toString().toLongOrNull() ?: field.getLong("value")
                            input.setText((current.coerceIn(field.getLong("min"), field.getLong("max")) + delta)
                                .coerceIn(field.getLong("min"), field.getLong("max")).toString())
                        }
                    }
                    val less = step(-1); val more = step(1)
                    numberButtons[key] = listOf(less, more)
                    row.addView(less, LinearLayout.LayoutParams(dp(48), dp(48)))
                    row.addView(input, LinearLayout.LayoutParams(dp(64), -2))
                    row.addView(more, LinearLayout.LayoutParams(dp(48), dp(48))); column.addView(row)
                    checks.add {
                        if (!dependent(key)) true else {
                            val number = input.text.toString().toLongOrNull()
                            val valid = number != null && number >= field.getLong("min") && number <= field.getLong("max")
                            if (valid) { values.put(key, number); input.error = null }
                            else input.error = context.getString(R.string.overlay_invalid_number, field.getLong("min"), field.getLong("max"))
                            valid
                        }
                    }
                }
                "choice" -> {
                    column.addView(TextView(theme).apply { text = field.getString("label") })
                    val choices = field.getJSONArray("choices")
                    column.addView(Spinner(theme).apply {
                        adapter = ArrayAdapter(theme, android.R.layout.simple_spinner_dropdown_item,
                            (0 until choices.length()).map { choices.getJSONObject(it).getString("label") })
                        setSelection((0 until choices.length()).firstOrNull { choices.getJSONObject(it).getString("value") == field.getString("value") } ?: 0)
                        onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
                            override fun onNothingSelected(parent: android.widget.AdapterView<*>?) {}
                            override fun onItemSelected(parent: android.widget.AdapterView<*>?, view: android.view.View?, position: Int, id: Long) {
                                values.put(key, choices.getJSONObject(position).getString("value")); dependencies()
                            }
                        }
                    })
                }
            }
        }
        dependencies()
        column.addView(TextView(theme).apply { text = context.getString(R.string.overlay_detection_confirm); setPadding(0, dp(8), 0, dp(4)) })
        val view = AlertDialog.Builder(theme).setTitle(template.getString("label"))
            .setView(ScrollView(theme).apply { addView(column) })
            .setNegativeButton(android.R.string.cancel, null).setPositiveButton(R.string.overlay_start, null).create()
        present(view)
        if (!view.isShowing) return
        view.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            if (submitted || !checks.map { it() }.all { it }) return@setOnClickListener
            submitted = true
            view.setCancelable(false)
            view.getButton(AlertDialog.BUTTON_POSITIVE).isEnabled = false
            view.getButton(AlertDialog.BUTTON_NEGATIVE).isEnabled = false
            worker.execute {
                if (LocalShizukuCapture.active()) {
                    LocalShizukuCapture.prepareForOverlayLaunch()
                }
                val reply = runCatching { JSONObject(NativeFgaBridge.launchCurrentPage(revision, template.getString("id"), values.toString()) ?: "{}") }.getOrNull()
                main.post {
                    submitted = false; dismiss()
                    if (!destroyed && reply?.has("taskId") != true) failure(if (reply?.optString("code") == "configuration_changed") R.string.overlay_configuration_changed else R.string.overlay_launch_failed_detail)
                }
            }
        }
    }
    fun destroy() {
        destroyed = true; cancelled = true; dismiss()
        // A pending native submission must deliver its task ID before targeted cancellation.
        if (!detecting) worker.shutdown()
    }
}

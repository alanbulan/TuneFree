-- 绑定模型 API Key 的来源 origin，防止修改地址后把旧密钥发送到新服务商。
ALTER TABLE llm_config ADD COLUMN api_key_origin TEXT NOT NULL DEFAULT '';

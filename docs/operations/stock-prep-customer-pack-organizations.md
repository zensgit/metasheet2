# 备料客户包:多公司部署下的归属

只有**一个部署里有多家公司**(严格方式)时才需要本页。单公司部署(兼容方式)行为不变,配置了下面的文件也不起收窄作用。

## 配置

| key | 内容 |
|---|---|
| `INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACK_ORGS_PATH` | 指向部署机上的未提交 JSON 文件,写明哪个客户包属于哪家公司 |

```json
{ "bindings": [ { "packId": "factory-a", "orgId": "<公司的 org_id>" } ] }
```

- 没写到的包只归 `default` 公司。
- 一个包只能归一家公司。要给两家用,得配两个包(不同 `packId`)。
- 本公司之外的包:列表里没有、预检里不出现;试装和安装答 403 `CUSTOMER_PACK_NOT_ALLOWED`,与不存在的包相同。项目建表重装、表头改中文也只认本公司的包。
- 写错会明确报错,不会当成“没绑定”放行:
  - 格式不对、同一个包写两次、包没在包目录里配置:插件注册时报错(兼容方式下同样报错)。
  - `orgId` 不存在:用到客户包的请求答 500 `CUSTOMER_PACK_ORG_BINDING_INVALID`,服务日志里写出是哪个 `orgId`。修正前,所有公司的这些请求都会被拒。
- 改这个文件要重启服务。

## 限制

1. **列映射(`INTEGRATION_CORE_STOCK_PREPARATION_EXT_FIELD_MAPPING_PATH`)全部署只有一份**,它引用一个包,就归那个包的公司。配置了列映射后,**其他公司读列映射的备料刷新会被拒**(403 `CUSTOMER_PACK_NOT_ALLOWED`,原因 `ext_field_mapping_pack`),包括拉取预览与写入、确认项对账、按项目建表前的来源检查、表格修复、执行恢复和受治理的归档。大 BOM 通道不读列映射,不受影响。需要两家公司同时刷新的部署,目前只能不配列映射,或另做按公司配置。
2. 动作配置里的 `extensionFieldIds`、目标表绑定、`STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS` 仍是全部署一份,本文件不改变它们。
3. 绑定之前已经装进别家表里的包,绑定不会撤回:表里的 `ext_` 列和选项值原样保留,需要时人工处理。
4. 预检在隐去了别家的沙箱表名时,给出的允许清单修复行带 `<keep the present entries>` 占位:在现有值后面追加,不要整行替换。多公司时预检只回报本公司客户包声明的表名和部署的绑定目标,允许清单里其余条目一律隐去;绑定目标是别家包的表时,用 `<target objectId>` 占位。按项目建表缺列(`STOCK_PREPARATION_PROJECT_TARGET_PACK_INCOMPLETE`)时,不回报只有别家包声明的列编号。

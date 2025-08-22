import { isObservable, toJS } from "mobx"
import {
  maybe,
  frozen,
  ModelType,
  getEnv,
  IModelType,
  IAnyModelType,
  ModelProperties,
  multiReference
} from "../../internal"

// 获取对象的类型字符串
function getObjectType(value: any) {
  return value == null
    ? value === undefined
      ? "[object Undefined]"
      : "[object Null]"
    : Object.prototype.toString.call(value)
}

// 检查是否为Symbol类型
function isSymbol(value: any) {
  const type = typeof value
  return (
    type === "symbol" ||
    (type === "object" && value !== null && getObjectType(value) === "[object Symbol]")
  )
}

// 定义无穷大常量
const INFINITY = 1 / 0

// 转换属性键为字符串
function toKey(value: any) {
  if (typeof value === "string" || isSymbol(value)) {
    return value
  }
  const result = "" + value
  return result === "0" && 1 / value === -INFINITY ? "-0" : result
}

// 假设这是一个解析路径字符串的函数
function parsePath(path: any) {
  // 将路径字符串转换为数组
  return path.split(".")
}

// 根据路径获取对象属性值
function getValueByPath(object: any, path: any) {
  if (object === null) {
    return undefined
  }

  // 处理路径字符串，移除开头的斜杠并将所有斜杠替换为点
  path = path.substring(1).replaceAll("/", ".")
  // 将路径字符串转换为数组
  path = parsePath(path)

  let index = 0
  const length = path.length

  // 循环遍历路径数组，逐层获取属性值
  while (object != null && index < length) {
    object = object[toKey(path[index++])]
  }

  // 如果成功遍历完整个路径，返回最终值，否则返回undefined
  return index && index === length ? object : undefined
}

// 创建路径代理工具
export interface IPathProxy {
  $attachInnerPath: string
  [key: string]: any
}

// 配置接口
export interface IAttachTypeConfig {
  referType: IAnyModelType[]
  propertyGen: (proxy: IPathProxy) => Record<string, any>
  name?: string
}

export class PathProxy implements IPathProxy {
  constructor(public $attachInnerPath: string = "") {
    const _proxy = new Proxy(this, {
      get: (target: PathProxy, property: string) => {
        if (property === "$attachInnerPath") {
          return target.$attachInnerPath
        }
        const newPath = `${target.$attachInnerPath}/${property}`
        return new PathProxy(newPath)
      }
    })
    return _proxy
  }
}

export class AttachType<
  PROPS extends ModelProperties, // 属性类型
  OTHERS, // 其他属性类型
  CustomC, // 创建时的自定义类型
  CustomS, // 快照的自定义类型
  MT extends IModelType<PROPS, OTHERS, CustomC, CustomS> // 模型实例类型
> extends ModelType<PROPS, OTHERS, CustomC, CustomS, MT> {
  refKeys: string[]

  constructor(config: IAttachTypeConfig) {
    const typeName = config.name || "AnonymousAttach"

    // 创建路径生成器实例
    const pathGenerator = new PathProxy()
    const propertyConfig = config.propertyGen(pathGenerator)

    // 验证配置
    if (typeof propertyConfig !== "object") {
      throw new Error("[mst]:illegal config")
    }
    if (!propertyConfig.ref) {
      throw new Error("[mst]:lose necessary param [ref] in config")
    }

    // 分离普通属性和路径属性
    const normalProps: { [key: string]: any } = {}
    const pathProps: { [key: string]: string } = {}

    // 分离处理配置中的属性
    Object.entries(propertyConfig).forEach(([key, value]: any) => {
      if (key !== "ref") {
        if (value instanceof PathProxy) {
          pathProps[key] = value.$attachInnerPath
        } else if (value.isType) {
          normalProps[key] = value
        }
      }
    })

    // 添加存储属性
    normalProps.$store = maybe(frozen())
    // 添加引用属性
    normalProps.ref = multiReference(config.referType, {
      // 处理引用失效的情况
      onInvalidated: (event) => {
        if (event.parent && event.invalidTarget) {
          // 创建存储对象
          const storeData: any = {
            $ref: event.invalidTarget?.id
          }

          // 保存路径属性的值
          Object.entries(pathProps).forEach(([key, path]) => {
            const value = getValueByPath(event.invalidTarget, path)
            storeData[key] =
              value && typeof value.toJSON === "function"
                ? value.toJSON()
                : isObservable(value)
                ? toJS(value)
                : value
          })

          // 更新存储
          event.parent.set$store(storeData)
        }
      }
    })

    // 调用父类构造函数
    super({
      name: typeName,
      properties: normalProps
    })

    // 保存引用键名
    this.refKeys = Object.keys(pathProps)

    this.preProcessor = (snapshot) => {
      if (snapshot.ref !== undefined) {
        snapshot.$store && delete snapshot.$store
        this.refKeys.forEach((key: string) => {
          snapshot[key] !== undefined && delete snapshot[key]
        })
      } else if (!snapshot.$store) {
        snapshot.$store = {}
        this.refKeys.forEach((key: string) => {
          snapshot.$store[key] = snapshot[key]
          delete snapshot[key]
        })
      }
      return snapshot
    }

    this.postProcessor = (snapshot) => {
      if (snapshot.ref !== undefined) {
        snapshot.$store && delete snapshot.$store
      } else {
        if (snapshot.$store) {
          Object.keys(snapshot.$store).forEach((key: string) => {
            snapshot[key] = snapshot.$store[key]
          })
        }
        delete snapshot.$store
      }
      return snapshot
    }

    // 添加视图
    return this.views((self) => {
      const views = {}
      Object.entries(pathProps).forEach(([key, path]) => {
        Object.defineProperty(views, key, {
          get: function () {
            return self.ref ? getValueByPath(self.ref, path) : self.$store?.[key]
          },
          enumerable: true,
          configurable: true
        })
      })
      return views
    }).actions((self) => {
      return {
        // 设置存储数据
        set$store(storeData: any): void {
          self.$store = storeData
        },

        // 重新链接引用
        relink(): void {
          if (!self.ref && self.$store?.$ref) {
            const refId = self.$store?.$ref
            const root = getEnv(self).refRoot

            if (root) {
              let target
              const treeNode = root.$treenode

              config.referType.some((type) => {
                target = treeNode.identifierCache.resolve(type, refId)
                return !!target
              })

              if (target) {
                self.ref = refId
                self.$store = undefined
              }
            }
          }
        }
      }
    }) as any
  }

  // 克隆并增强类型
  cloneAndEnhance(props: any) {
    const clone = super.cloneAndEnhance(props) as AttachType<PROPS, OTHERS, CustomC, CustomS, MT>
    clone.refKeys = this.refKeys
    return clone
  }
}

export function attach<
  PROPS extends ModelProperties,
  OTHERS,
  CustomC,
  CustomS,
  MT extends IModelType<PROPS, OTHERS, CustomC, CustomS>
>(referType: IAnyModelType[], propertyGen: (proxy: IPathProxy) => Record<string, any>): MT {
  return new AttachType({
    referType,
    propertyGen
  }) as unknown as MT
}

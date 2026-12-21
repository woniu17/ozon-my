# Gson 数据模型与泛型签名保留（开启 R8/minifyEnabled 后保证反序列化正常）
-keepattributes Signature, *Annotation*
-keep class com.yochylin.scanner.model.** { *; }
-keepclassmembers class com.yochylin.scanner.model.** { *; }

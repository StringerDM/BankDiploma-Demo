plugins {
    kotlin("jvm") version "2.2.21" apply false
    kotlin("plugin.spring") version "2.2.21" apply false
    id("org.springframework.boot") version "3.5.16" apply false
}
allprojects {
    group = "ru.bankdiploma"
    version = "0.1.0"
    repositories { mavenCentral() }
}

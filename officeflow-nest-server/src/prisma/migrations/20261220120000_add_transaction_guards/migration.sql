CREATE TABLE `transaction_guards` (
    `scope` VARCHAR(64) NOT NULL,
    `revision` BIGINT NOT NULL DEFAULT 1,
    PRIMARY KEY (`scope`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

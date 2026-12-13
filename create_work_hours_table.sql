-- ============================================================================
-- Tbl_WorkHours: خشتەی کاتەکانی دەوام بۆ سیستەمی تۆمارکردنی ئۆتۆمبێل
-- Database: Car_Registraion
-- ڕۆژانی شەممە (6) و هەینی (5) پشووە
-- ڕۆژی پێنج شەممە (4) دەوام تا 12:00
-- ڕۆژانی یەک شەممە (0) تا چوار شەممە (3) دەوام تا 13:00
-- ============================================================================

IF OBJECT_ID('dbo.Tbl_WorkHours', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.Tbl_WorkHours (
        DayOfWeek INT NOT NULL PRIMARY KEY,      -- 0=Sunday, 1=Monday, ..., 6=Saturday
        DayName NVARCHAR(50) NOT NULL,           -- ناوی ڕۆژ بە کوردی
        EndTime VARCHAR(5) NULL,                 -- کاتی کۆتایی دەوام (HH:MM) یان NULL بۆ پشوو
        IsHoliday BIT NOT NULL DEFAULT 0         -- 1 = پشوو، 0 = دەوامی ئاسایی
    );
END
GO

-- پاککردنەوە و پڕکردنەوەی خشتەکە بە شێوەیەکی ستاندارد
DELETE FROM dbo.Tbl_WorkHours;

INSERT INTO dbo.Tbl_WorkHours (DayOfWeek, DayName, EndTime, IsHoliday) VALUES
    (6, N'شەممە',       NULL,    1),
    (0, N'یەک شەممە',   '13:00', 0),
    (1, N'دوو شەممە',   '13:00', 0),
    (2, N'سێ شەممە',    '13:00', 0),
    (3, N'چوار شەممە',  '13:00', 0),
    (4, N'پێنج شەممە',  '12:00', 0),
    (5, N'هەینی',       NULL,    1);
GO

-- پێدانی مافی خوێندنەوە بە یوزەری NA
IF EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'NA')
BEGIN
    GRANT SELECT ON dbo.Tbl_WorkHours TO [NA];
END
GO

SELECT DayOfWeek, DayName, EndTime, IsHoliday
FROM dbo.Tbl_WorkHours
ORDER BY CASE WHEN DayOfWeek = 6 THEN 0 ELSE DayOfWeek + 1 END;
GO

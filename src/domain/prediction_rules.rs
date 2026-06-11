use chrono::{DateTime, Utc};

pub fn can_submit_prediction(now: DateTime<Utc>, kickoff_at: DateTime<Utc>) -> bool {
    now < kickoff_at
}

pub fn goal_error(
    predicted_home: i32,
    predicted_away: i32,
    actual_home: i32,
    actual_away: i32,
) -> i32 {
    (predicted_home - actual_home).abs() + (predicted_away - actual_away).abs()
}

pub fn exact_score_correct(
    predicted_home: i32,
    predicted_away: i32,
    actual_home: i32,
    actual_away: i32,
) -> bool {
    predicted_home == actual_home && predicted_away == actual_away
}

use chrono::{Duration, Utc};
use walrus_memory_backend::domain::prediction_rules::{
    can_submit_prediction, exact_score_correct, goal_error,
};

#[test]
fn prediction_submission_must_be_before_kickoff() {
    let now = Utc::now();
    assert!(can_submit_prediction(now, now + Duration::minutes(1)));
    assert!(!can_submit_prediction(now, now));
    assert!(!can_submit_prediction(now, now - Duration::minutes(1)));
}

#[test]
fn score_helpers_are_deterministic() {
    assert!(exact_score_correct(2, 1, 2, 1));
    assert!(!exact_score_correct(2, 1, 1, 2));
    assert_eq!(goal_error(2, 1, 1, 2), 2);
    assert_eq!(goal_error(0, 0, 3, 1), 4);
}
